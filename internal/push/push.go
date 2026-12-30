// Package push uploads store path closures to a nimbus cache.
package push

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/kclejeune/nimbus/internal/api"
	"github.com/kclejeune/nimbus/internal/chunker"
	"github.com/kclejeune/nimbus/internal/nix"
)

// Client compression avoids raw uploads that spend seconds in server-side
// WASM. When the server advertises client-side zstd support for a zstd cache,
// NARs >= zstdChunkedThreshold (matching the server's 8 MiB NAR_CHUNK_THRESHOLD)
// use client-side CDC and smaller NARs upload pre-compressed on PUT
// /_api/v1/upload-path — eliminating server-side WASM compression across all
// sizes. Older Workers and non-zstd caches keep the 64 MiB chunked cutoff.
const (
	zstdChunkedThreshold     = 8 * 1024 * 1024
	chunkedThreshold         = 64 * 1024 * 1024
	maxPrecompressedBodySize = zstdChunkedThreshold + 64*1024
)

// Servers without the chunk extension can still receive NARs below 100 MiB as
// a regular upload, falling back from chunked uploads on 404/405/501.
const rawUploadLimit = 100 * 1024 * 1024

// Small NARs on the simple path are dumped once into a pooled memory buffer
// rather than streamed over an io.Pipe + goroutine, avoiding pipe overhead
// and making 5xx retries free.
const smallNarBufferLimit = 4 * 1024 * 1024

// Shared compress+PUT budget across every path in a push. Chunker buffers
// are per path; owned upload chunks (≤16 MiB each) use these four slots.
const chunkUploadJobs = 4

// Concurrent SHA-256 workers for overlapping Pass-1 hashing with FastCDC.
const chunkHashJobs = 4

// Cap live pre-compressed <8 MiB payloads waiting on uploadGate / retries so
// high --jobs values cannot retain unbounded buffers under server backpressure.
const precompressInFlightLimit = 8

// Upper cap for slices returned to chunkBufPool so an unusually incompressible
// chunk cannot pin an oversized allocation in the pool.
const maxPooledChunkCap = chunker.MaxChunk + 1<<20

var (
	uploadSlots = make(chan struct{}, chunkUploadJobs)
	// Process-wide Pass-1 hashing budget so --jobs does not multiply pooled
	// chunk buffers across concurrent large uploads.
	hashSlots = make(chan struct{}, chunkHashJobs)
	// Process-wide cap on live pre-compressed simple-upload payloads.
	precompressSlots = make(chan struct{}, precompressInFlightLimit)

	chunkBufPool = sync.Pool{
		New: func() any {
			b := make([]byte, 0, chunker.MaxChunk)
			return &b
		},
	}
)

func acquireChunkBuf(n int) []byte {
	bp := chunkBufPool.Get().(*[]byte)
	b := *bp
	if cap(b) < n {
		b = make([]byte, n)
	} else {
		b = b[:n]
	}
	return b
}

func releaseChunkBuf(b []byte) {
	if b == nil || cap(b) > maxPooledChunkCap {
		return
	}
	b = b[:0]
	chunkBufPool.Put(&b)
}

// Process-wide zstd encoder: a per-path encoder would multiply codec state
// and memory by the number of paths in flight. Unified on SpeedBetterCompression
// across both chunked uploads and single-chunk pre-compressed uploads for high
// throughput without the 5-15x CPU penalty and extra memory of SpeedBestCompression.
var chunkEncoder = sync.OnceValues(func() (*zstd.Encoder, error) {
	return zstd.NewWriter(
		nil,
		zstd.WithEncoderLevel(zstd.SpeedBetterCompression),
		zstd.WithEncoderConcurrency(chunkUploadJobs),
	)
})

type Pusher struct {
	Client *api.Client
	Cache  string
	Jobs   int
	Out    io.Writer
	// Err receives diagnostics (skip warnings, per-path failures) so stdout
	// stays clean for progress output; falls back to Out when nil.
	Err io.Writer
	// SkipInvalid tolerates paths missing from the local store: they are
	// always skipped (never fail the batch), but without SkipInvalid their
	// presence makes Push return an error after the valid paths upload.
	SkipInvalid bool
	// NoClosure pushes exactly the given paths without computing closures.
	NoClosure bool
	// IgnoreUpstreamFilter asks the server not to drop paths that are already
	// fetchable from the cache's configured upstreams.
	IgnoreUpstreamFilter bool
	// NewProgress enables interactive progress for each Push call. Leave nil
	// for the line-oriented output used by pipes and non-interactive callers.
	NewProgress func() ProgressReporter
}

// ProgressReporter receives push events. Every call may come from any upload
// worker goroutine. PathProgressed carries an absolute byte count for the
// path's current attempt: a transport retry replays the NAR from zero, so the
// count can step backwards, and chunked uploads report pre-hashing and
// already-present chunks as sent, so it never exceeds NarSize.
type ProgressReporter interface {
	Start(cache string)
	Stage(label string)
	Ready(total int, totalBytes int64, alreadyPresent int)
	PathStarted(path string, narSize int64)
	PathProgressed(path string, sent int64)
	PathFinished(result PathProgress)
	Stop()
}

type PathProgress struct {
	Path         string
	NarSize      int64
	Elapsed      time.Duration
	Deduplicated bool
	Err          error
}

func (p PathProgress) Suffix() string {
	if p.Deduplicated {
		return "(deduplicated)"
	}
	return "(" + FormatRate(p.NarSize, p.Elapsed) + ")"
}

// FormatRate renders n bytes over elapsed as a throughput, e.g. "4.1 MiB/s".
func FormatRate(n int64, elapsed time.Duration) string {
	return FormatBytes(int64(float64(n)/max(elapsed.Seconds(), 0.001))) + "/s"
}

// textProgress is the line-oriented reporter used when no interactive one is
// configured — pipes, dumb terminals, CI logs.
type textProgress struct {
	out   io.Writer
	err   io.Writer
	cache string
}

func (t *textProgress) Start(cache string)           { t.cache = cache }
func (t *textProgress) Stage(string)                 {}
func (t *textProgress) PathStarted(string, int64)    {}
func (t *textProgress) PathProgressed(string, int64) {}
func (t *textProgress) Stop()                        {}

func (t *textProgress) Ready(total int, _ int64, alreadyPresent int) {
	_, _ = fmt.Fprintf(t.out, "→ Pushing %d paths to %q (%d already present or upstream)\n",
		total, t.cache, alreadyPresent)
}

func (t *textProgress) PathFinished(result PathProgress) {
	if result.Err != nil {
		_, _ = fmt.Fprintf(t.err, "✗ %s: %v\n", nix.BaseName(result.Path), result.Err)
		return
	}
	_, _ = fmt.Fprintf(t.out, "✓ %s %s\n", nix.BaseName(result.Path), result.Suffix())
}

// Push uploads the closures of the given paths, skipping whatever the server
// reports as already present (locally or in its upstream caches).
func (p *Pusher) Push(ctx context.Context, paths []string) error {
	// Paths missing from the local store never fail the batch — CI pushes
	// evaluated outPaths, and checks that `nix flake check` skipped as
	// foreign-platform were never built locally — but they do fail the exit
	// code unless SkipInvalid says they are expected.
	infos, invalid, err := nix.ResolveValidPathInfos(ctx, paths, !p.NoClosure)
	var invalidErr error
	if len(invalid) > 0 {
		level := "warning"
		if !p.SkipInvalid {
			level = "error"
			invalidErr = fmt.Errorf("skipped %d paths not valid in the local store", len(invalid))
		}
		for _, m := range invalid {
			fmt.Fprintf(p.errw(), "%s: skipping %s: not valid in the local store\n", level, m)
		}
	}
	if err != nil {
		return err
	}
	if len(infos) == 0 {
		if invalidErr != nil {
			return invalidErr
		}
		fmt.Fprintln(p.Out, "nothing to push")
		return nil
	}

	var progress ProgressReporter
	if p.NewProgress != nil {
		progress = p.NewProgress()
	}
	if progress == nil {
		progress = &textProgress{out: p.Out, err: p.errw()}
	}
	progress.Start(p.Cache)
	progress.Stage("Checking cache")
	defer progress.Stop()

	hashes := make([]string, len(infos))
	byHash := make(map[string]nix.PathInfo, len(infos))
	for i, info := range infos {
		hash := nix.HashPart(info.Path)
		hashes[i] = hash
		byHash[hash] = info
	}

	missing, err := p.Client.GetMissingPaths(ctx, p.Cache, hashes, p.IgnoreUpstreamFilter)
	if err != nil {
		return fmt.Errorf("querying %q for missing paths: %w", p.Cache, err)
	}

	var totalBytes int64
	uploadInfos := make([]nix.PathInfo, 0, len(missing))
	for _, hash := range missing {
		if info, ok := byHash[hash]; ok {
			uploadInfos = append(uploadInfos, info)
			totalBytes += info.NarSize
		}
	}
	progress.Ready(len(uploadInfos), totalBytes, len(infos)-len(uploadInfos))
	if len(uploadInfos) == 0 {
		return invalidErr
	}

	// Largest-first (LPT) scheduling starts big NARs immediately so they do
	// not sit at the tail stranding the remaining upload workers.
	slices.SortFunc(uploadInfos, func(a, b nix.PathInfo) int {
		return cmp.Compare(b.NarSize, a.NarSize)
	})

	jobs := max(p.Jobs, 1)
	queue := make(chan nix.PathInfo)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var pathErrs []error

	for range jobs {
		wg.Go(func() {
			for info := range queue {
				progress.PathStarted(info.Path, info.NarSize)
				result, err := p.uploadOne(ctx, info, func(sent int64) {
					progress.PathProgressed(info.Path, sent)
				})
				// Context cancellation (Ctrl-C) ends the worker; any other
				// failure is per-path — report it like the success line, keep
				// draining the queue, and aggregate for the exit status
				// instead of abandoning every path still pending.
				if err != nil && ctx.Err() != nil {
					return
				}
				result.Err = err
				progress.PathFinished(result)
				if err != nil {
					mu.Lock()
					pathErrs = append(pathErrs, fmt.Errorf("%s: %w", nix.BaseName(info.Path), err))
					mu.Unlock()
				}
			}
		})
	}

feed:
	for _, info := range uploadInfos {
		select {
		case queue <- info:
		case <-ctx.Done():
			break feed
		}
	}
	close(queue)
	wg.Wait()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if len(pathErrs) > 0 {
		// Per-path detail is emitted by the selected reporter; the summary wraps
		// the first error so errors.As classification (exit codes) still works.
		return fmt.Errorf(
			"%d of %d paths failed; first: %w",
			len(pathErrs),
			len(uploadInfos),
			pathErrs[0],
		)
	}
	return invalidErr
}

func (p *Pusher) errw() io.Writer { return cmp.Or(p.Err, p.Out) }

// uploadOne uploads a single path, reporting absolute NAR bytes sent through
// sent as the transfer advances.
func (p *Pusher) uploadOne(
	ctx context.Context,
	info nix.PathInfo,
	sent func(int64),
) (PathProgress, error) {
	start := time.Now()
	pathProgress := PathProgress{Path: info.Path, NarSize: info.NarSize}

	var result *api.UploadResult
	var err error
	zstdUpload := p.Client.SupportsZstdUpload(p.Cache)
	threshold := int64(chunkedThreshold)
	if zstdUpload {
		threshold = zstdChunkedThreshold
	}
	switch {
	case info.NarSize >= threshold:
		result, err = p.uploadChunked(ctx, info, sent)
	case zstdUpload && info.NarSize > 0:
		result, err = p.uploadPrecompressed(ctx, info, sent)
	default:
		result, err = p.uploadSimpleRaw(ctx, info, sent)
	}
	pathProgress.Elapsed = time.Since(start)
	if err != nil {
		return pathProgress, err
	}

	pathProgress.Deduplicated = strings.EqualFold(result.Kind, "deduplicated")
	return pathProgress, nil
}

func (p *Pusher) narInfo(info nix.PathInfo) *api.NarInfo {
	narInfo := &api.NarInfo{
		Cache:         p.Cache,
		StorePathHash: nix.HashPart(info.Path),
		StorePath:     info.Path,
		References:    info.References,
		Sigs:          info.Sigs,
		NarHash:       info.NarHash,
	}
	if narInfo.References == nil {
		narInfo.References = []string{}
	}
	if narInfo.Sigs == nil {
		narInfo.Sigs = []string{}
	}
	if info.Deriver != "" {
		narInfo.Deriver = &info.Deriver
	}
	if info.CA != "" {
		narInfo.CA = &info.CA
	}
	return narInfo
}

// uploadPrecompressed uploads a NAR below the 8 MiB single-chunk threshold on
// PUT /_api/v1/upload-path after compressing it natively into a dedicated
// slice, sending X-Nimbus-Nar-Compression: zstd. This avoids both the
// uncompressed wire transfer and server-side WASM compression. Each replay
// restarts the sent count from zero.
func (p *Pusher) uploadPrecompressed(
	ctx context.Context,
	info nix.PathInfo,
	sent func(int64),
) (*api.UploadResult, error) {
	select {
	case precompressSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	payload, compression, err := preparePrecompressedNar(ctx, info)
	if err != nil {
		<-precompressSlots
		return nil, err
	}
	result, err := p.Client.UploadPathWithCompression(
		ctx,
		p.narInfo(info),
		replayableBody(sent, func() (*countingReader, error) {
			return &countingReader{
				ReadCloser:  io.NopCloser(bytes.NewReader(payload)),
				wireSize:    int64(len(payload)),
				logicalSize: info.NarSize,
			}, nil
		}),
		int64(len(payload)),
		compression,
	)
	<-precompressSlots
	if err != nil {
		// During a rolling deploy/rollback, discovery can hit a new Worker
		// while PUT lands on an older Worker that ignores
		// X-Nimbus-Nar-Compression and rejects the compressed bytes with
		// 400 NAR hash mismatch. Fall back to raw upload once.
		var apiErr *api.Error
		if compression == "zstd" &&
			errors.As(err, &apiErr) &&
			apiErr.Status == 400 &&
			strings.Contains(apiErr.Message, "NAR hash mismatch") {
			sent(0)
			return p.uploadSimpleRaw(ctx, info, sent)
		}
		return nil, fmt.Errorf("upload: %w", err)
	}
	return result, nil
}

// uploadSimpleRaw uploads the uncompressed NAR in one request; the server
// compresses. Small NARs (<= 4 MiB) buffer once in memory and larger ones
// stream over an io.Pipe. Each replay restarts the sent count from zero.
func (p *Pusher) uploadSimpleRaw(
	ctx context.Context,
	info nix.PathInfo,
	sent func(int64),
) (*api.UploadResult, error) {
	if info.NarSize >= 0 && info.NarSize <= smallNarBufferLimit {
		// Dump lazily on the first open so the NAR is only read once the
		// upload gate admits the request; replays reuse the bytes.
		var cached []byte
		var dumped bool
		body := replayableBody(sent, func() (*countingReader, error) {
			if !dumped {
				nar, err := dumpNar(ctx, info)
				if err != nil {
					return nil, err
				}
				cached, dumped = nar, true
			}
			return &countingReader{ReadCloser: io.NopCloser(bytes.NewReader(cached))}, nil
		})
		result, err := p.Client.UploadPath(ctx, p.narInfo(info), body, info.NarSize)
		if err != nil {
			return nil, fmt.Errorf("upload: %w", err)
		}
		return result, nil
	}

	body := replayableBody(sent, func() (*countingReader, error) {
		pr, pw := io.Pipe()
		go func() {
			pw.CloseWithError(nix.DumpPath(ctx, pw, info.Path))
		}()
		return &countingReader{ReadCloser: pr}, nil
	})
	result, err := p.Client.UploadPath(ctx, p.narInfo(info), body, info.NarSize)
	if err != nil {
		return nil, fmt.Errorf("upload: %w", err)
	}
	return result, nil
}

// uploadChunked cuts the NAR with the server-compatible FastCDC, uploads only
// the chunks the server lacks (compressed client-side), then assembles the
// NAR from chunk references with a stateless complete call. Progress counts
// a chunk as sent once the server has it, whether it was uploaded here or
// already present, so a mostly-deduplicated NAR jumps ahead after the query.
func (p *Pusher) uploadChunked(
	ctx context.Context,
	info nix.PathInfo,
	sent func(int64),
) (*api.UploadResult, error) {
	// Pass 1: boundaries and hashes only, overlapping SHA-256 across a small
	// worker pool while FastCDC cuts the stream. Store paths are immutable, so
	// pass 2 slices the exact recorded sizes and verifies every chunk hash.
	descs, err := p.hashChunks(ctx, info.Path)
	if err != nil {
		return nil, err
	}

	query, err := p.Client.QueryChunks(ctx, p.narInfo(info), info.NarSize, descs)
	if err != nil {
		var response *api.Error
		unsupported := errors.Is(err, api.ErrChunkProofsUnsupported) ||
			(errors.As(err, &response) && (response.Status == 404 || response.Status == 405 || response.Status == 501))

		// A server advertising proofs must not silently turn a missing route
		// or malformed response into a second, potentially 100 MiB upload.
		if unsupported && p.Client.SupportsChunks(p.Cache) {
			return nil, fmt.Errorf(
				"server advertised chunk support but rejected the query, retry the push after rollout: %w",
				err,
			)
		}
		if info.NarSize < rawUploadLimit && unsupported {
			return p.uploadSimpleRaw(ctx, info, sent)
		}
		return nil, fmt.Errorf("querying missing chunks: %w", err)
	}
	if query.Kind == "deduplicated" {
		return &api.UploadResult{Kind: "deduplicated"}, nil
	}

	missing := make(map[string]bool, len(query.MissingChunkHashes))
	for _, h := range query.MissingChunkHashes {
		missing[h] = true
	}
	// Receipts for chunks the server already attributes to a cache this token
	// may read: those chunks are neither uploaded nor re-verified.
	for i := range descs {
		if proof, ok := query.Proofs[descs[i].Hash]; ok && !missing[descs[i].Hash] {
			descs[i].Proof = proof
		}
	}

	for attempt := 0; ; attempt++ {
		present := info.NarSize
		for _, desc := range descs {
			if missing[desc.Hash] {
				present -= desc.Size
			}
		}
		sent(present)
		if err := p.uploadMissingChunks(ctx, info, descs, missing, present, sent); err != nil {
			return nil, err
		}
		result, stillMissing, err := p.Client.CompleteChunks(
			ctx,
			p.narInfo(info),
			info.NarSize,
			descs,
		)
		if err != nil {
			var response *api.Error
			if errors.As(err, &response) && response.Status == 405 &&
				p.Client.SupportsChunks(p.Cache) {
				return nil, fmt.Errorf(
					"server advertised chunk support but rejected completion, retry the push after rollout: %w",
					err,
				)
			}
			if info.NarSize < rawUploadLimit && response != nil && response.Status == 405 {
				sent(0)
				return p.uploadSimpleRaw(ctx, info, sent)
			}
			return nil, fmt.Errorf("assembling NAR from chunks: %w", err)
		}
		if result != nil {
			return result, nil
		}
		if attempt >= 1 {
			return nil, fmt.Errorf("server still missing %d chunks after retry", len(stillMissing))
		}
		// GC raced the upload; re-send the listed chunks and retry once.
		missing = make(map[string]bool, len(stillMissing))
		for _, h := range stillMissing {
			missing[h] = true
		}
	}
}

// hashChunks runs Pass 1: FastCDC cutting overlapped with bounded parallel
// SHA-256 hashing over pooled chunk buffers.
func (p *Pusher) hashChunks(ctx context.Context, path string) ([]api.ChunkDesc, error) {
	var descs []api.ChunkDesc
	// One digest per chunk, each written by exactly one hashing goroutine.
	var sums []*[sha256.Size]byte
	var wg sync.WaitGroup

	err := p.eachChunk(ctx, path, func(chunk []byte) error {
		descs = append(descs, api.ChunkDesc{Size: int64(len(chunk))})
		sum := new([sha256.Size]byte)
		sums = append(sums, sum)
		select {
		case hashSlots <- struct{}{}:
		case <-ctx.Done():
			return ctx.Err()
		}
		buf := acquireChunkBuf(len(chunk))
		copy(buf, chunk)
		wg.Go(func() {
			defer func() {
				releaseChunkBuf(buf)
				<-hashSlots
			}()
			*sum = sha256.Sum256(buf)
		})
		return nil
	})
	wg.Wait()
	if err != nil {
		return nil, err
	}
	for i := range descs {
		descs[i].Hash = hex.EncodeToString(sums[i][:])
	}
	return descs, nil
}

// uploadMissingChunks re-dumps the NAR using the exact chunk boundaries from
// pass 1 (skipping FastCDC), verifies every chunk hash, and uploads each chunk
// in the missing set zstd-compressed as a single frame. sent receives base
// plus the raw bytes of every chunk the server has accepted so far.
func (p *Pusher) uploadMissingChunks(
	ctx context.Context,
	info nix.PathInfo,
	descs []api.ChunkDesc,
	missing map[string]bool,
	base int64,
	sent func(int64),
) error {
	if len(missing) == 0 {
		return nil
	}
	enc, err := chunkEncoder()
	if err != nil {
		return err
	}

	// Compression and PUTs fan out across chunks (bounded by uploadSlots);
	// already-present chunks are hash-verified in place without buffering.
	uctx, cancel := context.WithCancel(ctx)
	defer cancel()
	sem := uploadSlots
	var wg sync.WaitGroup
	var mu sync.Mutex
	var uploadErr error
	fail := func(err error) {
		mu.Lock()
		if uploadErr == nil {
			uploadErr = err
			cancel()
		}
		mu.Unlock()
	}

	uploaded := base
	queued := make(map[string]bool, len(missing))
	proofs := make(map[string]string, len(missing))
	// Credit all duplicate occurrences of a missing chunk hash when its single
	// content-addressed upload lands so progress reaches NarSize accurately.
	missingBytesByHash := make(map[string]int64, len(missing))
	for _, desc := range descs {
		if missing[desc.Hash] {
			missingBytesByHash[desc.Hash] += desc.Size
		}
	}

	w := &sliceChunkWriter{
		descs:   descs,
		missing: missing,
		queued:  queued,
		hasher:  sha256.New(),
		onMissing: func(desc api.ChunkDesc, raw []byte) error {
			select {
			case sem <- struct{}{}:
			case <-uctx.Done():
				releaseChunkBuf(raw)
				return context.Cause(uctx)
			}
			wg.Go(func() {
				defer func() { <-sem }()
				// Encode into a dedicated slice so net/http never aliases a
				// pooled buffer if it finishes reading asynchronously. Release
				// the raw chunk buffer before starting the network PUT.
				compressed := enc.EncodeAll(raw, nil)
				releaseChunkBuf(raw)

				proof, err := p.Client.UploadChunk(uctx, p.Cache, desc.Hash, compressed)
				if err != nil {
					fail(fmt.Errorf("uploading chunk %s: %w", desc.Hash[:12], err))
					return
				}
				mu.Lock()
				proofs[desc.Hash] = proof
				uploaded += missingBytesByHash[desc.Hash]
				sent(uploaded)
				mu.Unlock()
			})
			return nil
		},
	}
	defer w.cleanup()

	err = nix.DumpPath(uctx, w, info.Path)
	wg.Wait()
	mu.Lock()
	defer mu.Unlock()
	if uploadErr != nil {
		return uploadErr
	}
	if err != nil {
		return err
	}
	if err := w.finish(); err != nil {
		return err
	}
	for i := range descs {
		if proof, ok := proofs[descs[i].Hash]; ok {
			descs[i].Proof = proof
		}
	}
	return nil
}

// sliceChunkWriter partitions a NAR stream directly along Pass-1 chunk sizes
// without re-running FastCDC. Present chunks are verified in-place via hasher;
// missing chunks are gathered directly into a pooled buffer and handed off to
// onMissing without an extra copy.
type sliceChunkWriter struct {
	descs     []api.ChunkDesc
	missing   map[string]bool
	queued    map[string]bool
	hasher    hash.Hash
	onMissing func(desc api.ChunkDesc, raw []byte) error

	idx    int
	pos    int64
	curBuf []byte
	sumBuf [sha256.Size]byte
}

func (w *sliceChunkWriter) Write(p []byte) (int, error) {
	total := len(p)
	for len(p) > 0 {
		if w.idx >= len(w.descs) {
			return 0, errors.New("store path changed between passes")
		}
		desc := w.descs[w.idx]
		if w.pos == 0 {
			if w.missing[desc.Hash] && !w.queued[desc.Hash] {
				w.curBuf = acquireChunkBuf(int(desc.Size))
			} else {
				w.hasher.Reset()
			}
		}

		need := desc.Size - w.pos
		take := min(int64(len(p)), need)
		if w.curBuf != nil {
			copy(w.curBuf[w.pos:w.pos+take], p[:take])
		} else {
			_, _ = w.hasher.Write(p[:take])
		}
		w.pos += take
		p = p[take:]

		if w.pos < desc.Size {
			continue
		}

		var hexHash string
		if w.curBuf != nil {
			sum := sha256.Sum256(w.curBuf)
			hexHash = hex.EncodeToString(sum[:])
		} else {
			sum := w.hasher.Sum(w.sumBuf[:0])
			hexHash = hex.EncodeToString(sum)
		}
		if hexHash != desc.Hash {
			return 0, errors.New("store path changed between passes")
		}

		w.idx++
		w.pos = 0
		if w.curBuf != nil {
			w.queued[desc.Hash] = true
			buf := w.curBuf
			w.curBuf = nil
			if err := w.onMissing(desc, buf); err != nil {
				return 0, err
			}
		}
	}
	return total, nil
}

func (w *sliceChunkWriter) finish() error {
	if w.idx != len(w.descs) || w.pos != 0 {
		return errors.New("store path changed between passes")
	}
	return nil
}

func (w *sliceChunkWriter) cleanup() {
	if w.curBuf != nil {
		releaseChunkBuf(w.curBuf)
		w.curBuf = nil
	}
}

// preparePrecompressedNar dumps a <8 MiB NAR and zstd-compresses it under the
// process-wide hashSlots cap so high -j values cannot multiply raw dump
// buffers while releasing the raw bytes as soon as encoding finishes.
func preparePrecompressedNar(
	ctx context.Context,
	info nix.PathInfo,
) (payload []byte, compression string, err error) {
	enc, err := chunkEncoder()
	if err != nil {
		return nil, "", err
	}
	select {
	case hashSlots <- struct{}{}:
	case <-ctx.Done():
		return nil, "", ctx.Err()
	}
	defer func() { <-hashSlots }()

	raw, err := dumpNar(ctx, info)
	if err != nil {
		return nil, "", fmt.Errorf("dumping NAR: %w", err)
	}
	if int64(len(raw)) != info.NarSize {
		return nil, "", fmt.Errorf(
			"NAR dump size mismatch: got %d bytes, expected %d",
			len(raw),
			info.NarSize,
		)
	}
	compressed := enc.EncodeAll(raw, nil)
	if int64(len(compressed)) > maxPrecompressedBodySize {
		// Rare incompressible NAR near 8 MiB: send the already-dumped raw
		// bytes instead of exceeding the server's pre-compressed body cap.
		return raw, "", nil
	}
	return compressed, "zstd", nil
}

// dumpNar serializes info.Path into a fresh (never pooled) slice, refusing to
// grow past the registered NarSize.
func dumpNar(ctx context.Context, info nix.PathInfo) ([]byte, error) {
	buf := bytes.NewBuffer(make([]byte, 0, int(info.NarSize)))
	lw := &limitedBufferWriter{buf: buf, limit: info.NarSize}
	if err := nix.DumpPath(ctx, lw, info.Path); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// replayableBody adapts open into an upload body factory whose every replay
// restarts progress from zero. open must yield identical bytes per call.
func replayableBody(
	sent func(int64),
	open func() (*countingReader, error),
) func() (io.ReadCloser, error) {
	attempt := 0
	return func() (io.ReadCloser, error) {
		r, err := open()
		if err != nil {
			return nil, err
		}
		if attempt > 0 {
			sent(0)
		}
		attempt++
		r.sent = sent
		return r, nil
	}
}

// limitedBufferWriter caps in-memory NAR buffering at the registered NarSize
// so a mismatching or unexpected dump cannot allocate unbounded memory.
type limitedBufferWriter struct {
	buf     *bytes.Buffer
	limit   int64
	written int64
}

func (w *limitedBufferWriter) Write(p []byte) (int, error) {
	if w.written+int64(len(p)) > w.limit {
		return 0, fmt.Errorf("NAR dump exceeded registered size (%d bytes)", w.limit)
	}
	n, err := w.buf.Write(p)
	w.written += int64(n)
	return n, err
}

// progressGranularity spaces countingReader reports: the transport reads in
// 32 KiB pieces and every report is a synchronous hand-off to the renderer,
// so reporting each read would throttle the upload on render cost.
const progressGranularity = 1 << 20

// countingReader reports the cumulative logical NAR bytes the transport has
// consumed from a stream, once per progressGranularity and at end of stream.
// When uploading a pre-compressed body (wireSize != logicalSize), wire bytes
// are scaled proportionally to logicalSize so progress bars reach 100%.
type countingReader struct {
	io.ReadCloser
	n, reported           int64
	wireSize, logicalSize int64
	sent                  func(int64)
}

func (r *countingReader) Read(p []byte) (int, error) {
	n, err := r.ReadCloser.Read(p)
	r.n += int64(n)
	logical := r.n
	if r.wireSize > 0 && r.logicalSize > 0 {
		if errors.Is(err, io.EOF) || r.n >= r.wireSize {
			logical = r.logicalSize
		} else {
			logical = min(r.logicalSize, (r.n*r.logicalSize)/r.wireSize)
		}
	}
	if logical-r.reported >= progressGranularity || (err != nil && logical > r.reported) {
		r.reported = logical
		r.sent(logical)
	}
	return n, err
}

// eachChunk streams the NAR dump through a pooled FastCDC cutter.
func (p *Pusher) eachChunk(ctx context.Context, path string, emit func([]byte) error) error {
	cutter := chunker.Acquire()
	defer chunker.Release(cutter)
	w := &chunkWriter{cutter: cutter, emit: emit}
	if err := nix.DumpPath(ctx, w, path); err != nil {
		return err
	}
	return cutter.Finish(emit)
}

type chunkWriter struct {
	cutter *chunker.Chunker
	emit   func([]byte) error
}

func (w *chunkWriter) Write(p []byte) (int, error) {
	if err := w.cutter.Push(p, w.emit); err != nil {
		return 0, err
	}
	return len(p), nil
}

// FormatBytes renders a byte count with 1024-based units, e.g. "50.0 GiB".
func FormatBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for m := n / unit; m >= unit; m /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(n)/float64(div), "KMGTPE"[exp])
}
