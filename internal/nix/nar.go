package nix

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
)

const narIOBufSize = 256 * 1024

var (
	narWriterPool = sync.Pool{
		New: func() any {
			return bufio.NewWriterSize(io.Discard, narIOBufSize)
		},
	}
	narCopyBufPool = sync.Pool{
		New: func() any {
			b := make([]byte, narIOBufSize)
			return &b
		},
	}
)

var (
	narZeroPad = [8]byte{}

	// Pre-encoded NAR structural tokens (uint64_le length + bytes + 8-byte pad).
	narMagic      = encodeNarString("nix-archive-1")
	narOpen       = encodeNarString("(")
	narClose      = encodeNarString(")")
	narType       = encodeNarString("type")
	narRegular    = encodeNarString("regular")
	narExecutable = encodeNarString("executable")
	narEmpty      = encodeNarString("")
	narContents   = encodeNarString("contents")
	narSymlink    = encodeNarString("symlink")
	narTarget     = encodeNarString("target")
	narDirectory  = encodeNarString("directory")
	narEntry      = encodeNarString("entry")
	narName       = encodeNarString("name")
	narNode       = encodeNarString("node")
)

func encodeNarString(s string) []byte {
	n := len(s)
	pad := (8 - (n & 7)) & 7
	out := make([]byte, 8+n+pad)
	binary.LittleEndian.PutUint64(out[:8], uint64(n))
	copy(out[8:], s)
	return out
}

// dumpPathNative serializes storePath directly in NAR format without spawning
// `nix-store --dump`. It handles arbitrary filenames (including names starting
// with "..") in exact byte-lexicographical order and matches Nix's S_IXUSR
// executable bit semantics.
func dumpPathNative(
	ctx context.Context,
	w io.Writer,
	storePath string,
	rootInfo fs.FileInfo,
) error {
	bw := narWriterPool.Get().(*bufio.Writer)
	bw.Reset(w)
	defer func() {
		bw.Reset(io.Discard)
		narWriterPool.Put(bw)
	}()

	copyBufPtr := narCopyBufPool.Get().(*[]byte)
	copyBuf := *copyBufPtr
	defer narCopyBufPool.Put(copyBufPtr)

	nw := &narWriter{
		ctx:     ctx,
		w:       bw,
		copyBuf: copyBuf,
	}
	if err := nw.writeRaw(narMagic); err != nil {
		return err
	}
	if err := nw.dumpNode(storePath, rootInfo); err != nil {
		return err
	}
	return bw.Flush()
}

type narWriter struct {
	ctx     context.Context
	w       *bufio.Writer
	copyBuf []byte
	lenBuf  [8]byte
}

func (nw *narWriter) writeRaw(b []byte) error {
	_, err := nw.w.Write(b)
	return err
}

func (nw *narWriter) writeUint64(n uint64) error {
	binary.LittleEndian.PutUint64(nw.lenBuf[:], n)
	_, err := nw.w.Write(nw.lenBuf[:])
	return err
}

func (nw *narWriter) writeString(s string) error {
	if err := nw.writeUint64(uint64(len(s))); err != nil {
		return err
	}
	if _, err := nw.w.WriteString(s); err != nil {
		return err
	}
	if pad := (8 - (len(s) & 7)) & 7; pad != 0 {
		if _, err := nw.w.Write(narZeroPad[:pad]); err != nil {
			return err
		}
	}
	return nil
}

func (nw *narWriter) dumpNode(path string, info fs.FileInfo) error {
	if err := nw.ctx.Err(); err != nil {
		return err
	}
	if err := nw.writeRaw(narOpen); err != nil {
		return err
	}
	if err := nw.writeRaw(narType); err != nil {
		return err
	}

	mode := info.Mode()
	switch {
	case mode.IsRegular():
		if err := nw.dumpRegular(path, nil, info); err != nil {
			return err
		}
	case mode&fs.ModeSymlink != 0:
		if err := nw.dumpSymlink(path); err != nil {
			return err
		}
	case mode.IsDir():
		if err := nw.dumpDir(path); err != nil {
			return err
		}
	default:
		return fmt.Errorf("unsupported file type %s at %s", mode.Type(), path)
	}

	return nw.writeRaw(narClose)
}

func (nw *narWriter) dumpEntryNode(path string, entry fs.DirEntry) error {
	if err := nw.ctx.Err(); err != nil {
		return err
	}
	modeType := entry.Type()
	switch {
	case modeType == 0:
		// Regular file: open and fstat in one shot instead of lstat + open.
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		info, err := f.Stat()
		if err != nil {
			_ = f.Close()
			return err
		}
		if !info.Mode().IsRegular() {
			_ = f.Close()
			return fmt.Errorf("file type changed at %s", path)
		}
		if err := nw.writeRaw(narOpen); err != nil {
			_ = f.Close()
			return err
		}
		if err := nw.writeRaw(narType); err != nil {
			_ = f.Close()
			return err
		}
		err = nw.dumpRegular(path, f, info)
		if closeErr := f.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return err
		}
		return nw.writeRaw(narClose)

	case modeType&fs.ModeSymlink != 0:
		if err := nw.writeRaw(narOpen); err != nil {
			return err
		}
		if err := nw.writeRaw(narType); err != nil {
			return err
		}
		if err := nw.dumpSymlink(path); err != nil {
			return err
		}
		return nw.writeRaw(narClose)

	case modeType.IsDir():
		if err := nw.writeRaw(narOpen); err != nil {
			return err
		}
		if err := nw.writeRaw(narType); err != nil {
			return err
		}
		if err := nw.dumpDir(path); err != nil {
			return err
		}
		return nw.writeRaw(narClose)

	default:
		// Filesystems returning DT_UNKNOWN (or irregular types) fall back to Lstat.
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		return nw.dumpNode(path, info)
	}
}

func (nw *narWriter) dumpRegular(path string, f *os.File, info fs.FileInfo) error {
	if err := nw.writeRaw(narRegular); err != nil {
		return err
	}
	// Nix sets executable iff owner-execute (S_IXUSR, 0o100) is set.
	if info.Mode()&0o100 != 0 {
		if err := nw.writeRaw(narExecutable); err != nil {
			return err
		}
		if err := nw.writeRaw(narEmpty); err != nil {
			return err
		}
	}
	if err := nw.writeRaw(narContents); err != nil {
		return err
	}

	size := info.Size()
	if size < 0 {
		return fmt.Errorf("negative file size %d at %s", size, path)
	}
	if err := nw.writeUint64(uint64(size)); err != nil {
		return err
	}

	if size > 0 {
		if f == nil {
			var err error
			f, err = os.Open(path)
			if err != nil {
				return err
			}
			defer func() { _ = f.Close() }()
		}
		var written int64
		for written < size {
			if err := nw.ctx.Err(); err != nil {
				return err
			}
			// Request one extra byte past remaining size when it fits in
			// copyBuf so a grown file is detected without a second read syscall.
			n, rerr := f.Read(nw.copyBuf)
			if n > 0 {
				if written+int64(n) > size {
					return fmt.Errorf("file %s grew during NAR dump", path)
				}
				if _, werr := nw.w.Write(nw.copyBuf[:n]); werr != nil {
					return werr
				}
				written += int64(n)
			}
			if rerr != nil {
				if errors.Is(rerr, io.EOF) {
					break
				}
				return rerr
			}
		}
		if written != size {
			return fmt.Errorf(
				"file %s truncated during NAR dump (%d/%d bytes)",
				path,
				written,
				size,
			)
		}
		if pad := int((8 - (uint64(size) & 7)) & 7); pad != 0 {
			if _, err := nw.w.Write(narZeroPad[:pad]); err != nil {
				return err
			}
		}
	}
	return nil
}

func (nw *narWriter) dumpSymlink(path string) error {
	target, err := os.Readlink(path)
	if err != nil {
		return err
	}
	if err := nw.writeRaw(narSymlink); err != nil {
		return err
	}
	if err := nw.writeRaw(narTarget); err != nil {
		return err
	}
	return nw.writeString(target)
}

func (nw *narWriter) dumpDir(path string) error {
	if err := nw.writeRaw(narDirectory); err != nil {
		return err
	}
	// os.ReadDir sorts entries by Name() using raw byte order, matching Nix's
	// std::string ordering, and omits "." and ".." without miscounting "..*".
	entries, err := os.ReadDir(path)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := nw.writeRaw(narEntry); err != nil {
			return err
		}
		if err := nw.writeRaw(narOpen); err != nil {
			return err
		}
		if err := nw.writeRaw(narName); err != nil {
			return err
		}
		if err := nw.writeString(entry.Name()); err != nil {
			return err
		}
		if err := nw.writeRaw(narNode); err != nil {
			return err
		}
		if err := nw.dumpEntryNode(filepath.Join(path, entry.Name()), entry); err != nil {
			return err
		}
		if err := nw.writeRaw(narClose); err != nil {
			return err
		}
	}
	return nil
}
