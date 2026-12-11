// Package chunker is a FastCDC cutter bit-identical to the server's
// (web/src/lib/server/attic/chunking.ts): same gear table, masks, and
// min/avg/max sizes, so chunks cut client-side for large NARs dedup against
// chunks the server cut itself. The golden test pins the boundaries; any
// change here or in the TS module breaks dedup between the two.
package chunker

import "sync"

const (
	MinChunk     = 2 * 1024 * 1024
	avgChunkBits = 23
	AvgChunk     = 1 << avgChunkBits
	MaxChunk     = 16 * 1024 * 1024

	// FastCDC normalization: a stricter mask before the average size, a
	// looser one after, pulling the size distribution toward AvgChunk.
	maskS = (1 << (avgChunkBits + 1)) - 1
	maskL = (1 << (avgChunkBits - 1)) - 1

	// The rolling gear hash is 31 bits wide with a 1-bit left shift per byte,
	// so every bit from before (MinChunk - 31) is shifted out before the first
	// cut check at i == MinChunk.
	gearWindow = 31

	// Slack above MaxChunk so typical write sizes (up to 256 KiB) land in one
	// copy without holding a full second MaxChunk in memory.
	bufSize = MaxChunk + 256*1024
)

var chunkerPool = sync.Pool{
	New: func() any {
		return New()
	},
}

// Acquire returns a reset Chunker from the pool. Return it with Release once
// done; callers must not retain slices emitted by Push/Finish after Release.
func Acquire() *Chunker {
	c := chunkerPool.Get().(*Chunker)
	c.Reset()
	return c
}

// Release returns a Chunker to the pool.
func Release(c *Chunker) {
	if c == nil {
		return
	}
	c.Reset()
	chunkerPool.Put(c)
}

// gear mirrors the server's deterministic 31-bit table (splitmix32 seeded
// 0x9e3779b9). The values must never change: chunk boundaries — and
// therefore dedup — depend on them.
var gear = func() (g [256]uint32) {
	s := uint32(0x9e3779b9)
	for i := range g {
		s += 0x9e3779b9
		z := s
		z ^= z >> 16
		z *= 0x21f0aaad
		z ^= z >> 15
		z *= 0x735a2d97
		z ^= z >> 15
		g[i] = z & 0x7fffffff
	}
	return g
}()

// Chunker is an incremental FastCDC cutter: feed arbitrary blocks with Push,
// which emits chunks as they complete; Finish emits the remainder.
type Chunker struct {
	// Holds the current unfinished chunk plus incoming slack. A cut is forced
	// at MaxChunk, so len never exceeds MaxChunk for long.
	buf     []byte
	len     int
	scanned int
	hash    uint32
}

func New() *Chunker {
	return &Chunker{buf: make([]byte, bufSize)}
}

// Reset discards buffered bytes and resets rolling state for reuse.
func (c *Chunker) Reset() {
	c.len = 0
	c.scanned = 0
	c.hash = 0
}

// Push feeds data, calling emit for each completed chunk. The emitted slice
// aliases the chunker's buffer and is only valid during the call.
func (c *Chunker) Push(data []byte, emit func([]byte) error) error {
	for len(data) > 0 {
		take := min(len(c.buf)-c.len, len(data))
		copy(c.buf[c.len:], data[:take])
		c.len += take
		data = data[take:]
		if err := c.scan(emit); err != nil {
			return err
		}
	}
	return nil
}

// Finish emits any remainder as the final chunk and resets the chunker.
func (c *Chunker) Finish(emit func([]byte) error) error {
	if c.len == 0 {
		return nil
	}
	rest := c.buf[:c.len]
	c.len, c.scanned, c.hash = 0, 0, 0
	return emit(rest)
}

func (c *Chunker) scan(emit func([]byte) error) error {
	const warmupStart = MinChunk - gearWindow
	i := c.scanned
	hash := c.hash

	for {
		// 1. Skip bytes before the 31-byte gear warmup window: their bits are
		// shifted past bit 30 before the first cut check at length MinChunk.
		if i < warmupStart {
			if c.len <= warmupStart {
				c.scanned = c.len
				c.hash = 0
				return nil
			}
			i = warmupStart
			hash = 0
		}

		// 2. Warm up the rolling gear hash over [MinChunk-31, MinChunk-1).
		// Byte MinChunk-1 is processed in phase 3, where length MinChunk is
		// first tested against maskS.
		if i < MinChunk-1 {
			end := min(c.len, MinChunk-1)
			for _, b := range c.buf[i:end] {
				hash = (hash << 1) + gear[b]
			}
			i = end
			if i < MinChunk-1 {
				c.scanned = i
				c.hash = hash & 0x7fffffff
				return nil
			}
		}

		// 3. Stricter maskS over lengths [MinChunk, AvgChunk-1], i.e. byte
		// indices [MinChunk-1, AvgChunk-1). Bit 31 only shifts left and never
		// affects bits 0..23 tested by maskS.
		cut := false
		if i < AvgChunk-1 {
			end := min(c.len, AvgChunk-1)
			for _, b := range c.buf[i:end] {
				hash = (hash << 1) + gear[b]
				i++
				if hash&maskS == 0 {
					cut = true
					break
				}
			}
			if !cut && i < AvgChunk-1 {
				c.scanned = i
				c.hash = hash & 0x7fffffff
				return nil
			}
		}

		// 4. Looser maskL over lengths [AvgChunk, MaxChunk], i.e. byte indices
		// [AvgChunk-1, MaxChunk).
		if !cut {
			end := min(c.len, MaxChunk)
			for _, b := range c.buf[i:end] {
				hash = (hash << 1) + gear[b]
				i++
				if hash&maskL == 0 {
					cut = true
					break
				}
			}
			if !cut && i < MaxChunk {
				c.scanned = i
				c.hash = hash & 0x7fffffff
				return nil
			}
		}

		// Cut at length i (either a mask hit or forced at MaxChunk).
		err := emit(c.buf[:i])
		// Compact and reset state regardless of emit outcome so the
		// chunker's invariants hold even when the caller returns an error.
		copy(c.buf, c.buf[i:c.len])
		c.len -= i
		i = 0
		hash = 0
		if err != nil {
			c.scanned, c.hash = 0, 0
			return err
		}
	}
}
