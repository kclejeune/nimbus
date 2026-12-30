package push

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/klauspost/compress/zstd"

	"github.com/kclejeune/nimbus/internal/api"
	"github.com/kclejeune/nimbus/internal/nix"
)

func TestUploadOneStrategies(t *testing.T) {
	// A file-backed dump avoids depending on an installed Nix store. The
	// transport, native codec, FastCDC passes and receipt forwarding are real.
	dir := t.TempDir()
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(
		filepath.Join(dir, "nix-store"),
		[]byte("#!/bin/sh\nexec cat \"$NIMBUS_TEST_NAR\"\n"),
		0o755,
	); err != nil {
		t.Fatal(err)
	}
	large := filepath.Join(dir, "large.nar")
	file, err := os.Create(large)
	if err != nil {
		t.Fatal(err)
	}
	// Distinct MiB blocks keep the fixture compressible without making all
	// chunks identical, so completion must preserve their order.
	for i := range 64 {
		if _, err := file.Write(bytes.Repeat([]byte{byte(i)}, 1<<20)); err != nil {
			t.Fatal(err)
		}
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	fullHash := sha256.New()
	file, err = os.Open(large)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(fullHash, file); err != nil {
		t.Fatal(err)
	}
	file.Close()
	largeHash := hex.EncodeToString(fullHash.Sum(nil))
	small := filepath.Join(dir, "small.nar")
	smallBytes := []byte("small NAR payload")
	if err := os.WriteFile(small, smallBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	smallSum := sha256.Sum256(smallBytes)
	for _, tc := range []struct {
		name                                                    string
		size                                                    int64
		path, hash                                              string
		queryStatus                                             int
		advertised, oldProofs, chunked, wantErr, rejectComplete bool
	}{
		{name: "small raw", size: int64(len(smallBytes)), path: small, hash: hex.EncodeToString(smallSum[:])},
		{name: "64 MiB compressed with completion", size: 64 << 20, path: large, hash: largeHash, chunked: true},
		{name: "64 MiB legacy raw fallback", size: 64 << 20, path: large, hash: largeHash, queryStatus: 404},
		{name: "64 MiB legacy receipts fallback", size: 64 << 20, path: large, hash: largeHash, oldProofs: true},
		{name: "advertised chunks cannot silently downgrade", size: 64 << 20, path: large, hash: largeHash, queryStatus: 404, advertised: true, wantErr: true},
		{name: "advertised missing receipts", size: 64 << 20, path: large, hash: largeHash, advertised: true, oldProofs: true, wantErr: true},
		{name: "advertised completion 405", size: 64 << 20, path: large, hash: largeHash, advertised: true, rejectComplete: true, wantErr: true},
		{name: "permission errors do not fall back", size: 64 << 20, path: large, hash: largeHash, queryStatus: 403, wantErr: true},
		// Metadata is sufficient to test the raw-limit guard; the unsupported
		// server rejects the chunk query before checking the manifest size.
		{name: "100 MiB cannot use legacy raw fallback", size: 100 << 20, path: large, hash: largeHash, queryStatus: 404, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("NIMBUS_TEST_NAR", tc.path)
			var mu sync.Mutex
			var queryCount, rawCount, completeCount int
			stored := map[string][]byte{}
			server := httptest.NewServer(
				http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					mu.Lock()
					defer mu.Unlock()
					defer r.Body.Close()
					w.Header().Set("Content-Type", "application/json")
					switch {
					case r.URL.Path == "/_api/v1/get-missing-paths":
						w.Header().Set("X-Nimbus-Chunk-Upload", "proofs-v1")
						_, _ = io.WriteString(w, `{"missing_paths":[]}`)
					case r.URL.Path == "/_api/v1/upload-path/chunks":
						queryCount++
						if tc.queryStatus != 0 {
							w.WriteHeader(tc.queryStatus)
							_, _ = io.WriteString(w, `{"error":"unsupported or forbidden"}`)
							return
						}
						var request struct {
							Chunks []api.ChunkDesc `json:"chunks"`
						}
						if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
							t.Error(err)
							w.WriteHeader(400)
							return
						}
						missing := make([]string, len(request.Chunks))
						for i, c := range request.Chunks {
							missing[i] = c.Hash
						}
						response := map[string]any{
							"kind":                 "pending",
							"missing_chunk_hashes": missing,
						}
						if !tc.oldProofs {
							response["proofs"] = map[string]string{}
						}
						_ = json.NewEncoder(w).Encode(response)
					case r.Method == "PUT" && strings.HasPrefix(r.URL.Path, "/_api/v1/upload-path/chunks/"):
						hash := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
						reader, err := zstd.NewReader(r.Body)
						if err != nil {
							t.Error(err)
							w.WriteHeader(400)
							return
						}
						raw, err := io.ReadAll(reader)
						reader.Close()
						if err != nil {
							t.Error(err)
							w.WriteHeader(400)
							return
						}
						sum := sha256.Sum256(raw)
						if hex.EncodeToString(sum[:]) != hash {
							t.Error("chunk hash mismatch")
							w.WriteHeader(400)
							return
						}
						stored[hash] = raw
						_ = json.NewEncoder(w).
							Encode(map[string]any{"ok": true, "proof": "receipt-" + hash})
					case r.URL.Path == "/_api/v1/upload-path/chunks/complete":
						completeCount++
						if tc.rejectComplete {
							w.WriteHeader(405)
							return
						}
						var request struct {
							Chunks  []api.ChunkDesc `json:"chunks"`
							NarSize int64           `json:"nar_size"`
						}
						if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
							t.Error(err)
							w.WriteHeader(400)
							return
						}
						digest := sha256.New()
						var size int64
						for _, c := range request.Chunks {
							if c.Proof != "receipt-"+c.Hash {
								t.Error("missing receipt")
								w.WriteHeader(400)
								return
							}
							raw := stored[c.Hash]
							digest.Write(raw)
							size += int64(len(raw))
						}
						if size != request.NarSize ||
							hex.EncodeToString(digest.Sum(nil)) != tc.hash {
							t.Error("assembled NAR mismatch")
							w.WriteHeader(400)
							return
						}
						_, _ = io.WriteString(w, `{"kind":"uploaded"}`)
					case r.URL.Path == "/_api/v1/upload-path":
						rawCount++
						digest := sha256.New()
						size, err := io.Copy(digest, r.Body)
						if err != nil || size != tc.size ||
							hex.EncodeToString(digest.Sum(nil)) != tc.hash {
							t.Error("raw NAR mismatch", err)
							w.WriteHeader(400)
							return
						}
						_, _ = io.WriteString(w, `{"kind":"uploaded"}`)
					default:
						t.Error("unexpected endpoint", r.URL.Path)
						w.WriteHeader(404)
					}
				}),
			)
			defer server.Close()
			p := Pusher{Client: api.New(server.URL, "token"), Cache: "test"}
			if tc.advertised {
				if _, err := p.Client.GetMissingPaths(
					t.Context(),
					"test",
					[]string{"a"},
					false,
				); err != nil {
					t.Fatal(err)
				}
			}
			_, err := p.uploadOne(
				context.Background(),
				nix.PathInfo{
					Path:    "/nix/store/" + strings.Repeat("a", 32) + "-test",
					NarHash: "sha256:" + tc.hash,
					NarSize: tc.size,
				},
				func(int64) {},
			)
			mu.Lock()
			defer mu.Unlock()
			if (err != nil) != tc.wantErr {
				t.Fatalf("upload error: %v", err)
			}
			if tc.wantErr {
				if tc.advertised && !strings.Contains(err.Error(), "retry the push") {
					t.Fatal(err)
				}
				if rawCount != 0 || (completeCount == 1) != tc.rejectComplete {
					t.Fatal("error retried with a different upload protocol")
				}
				return
			}
			if tc.chunked {
				if queryCount != 1 || completeCount != 1 || rawCount != 0 || len(stored) == 0 {
					t.Fatal("chunked path not completed")
				}
			} else if rawCount != 1 || completeCount != 0 {
				t.Fatal("raw path not completed")
			}
		})
	}
}

func TestSliceChunkWriterMixedDuplicateAndMutationDetection(t *testing.T) {
	chunks := [][]byte{
		bytes.Repeat([]byte("A"), 1024),
		bytes.Repeat([]byte("B"), 2048),
		bytes.Repeat([]byte("A"), 1024), // duplicate of chunk 0
		bytes.Repeat([]byte("C"), 513),
	}
	descs := make([]api.ChunkDesc, len(chunks))
	var stream []byte
	for i, c := range chunks {
		sum := sha256.Sum256(c)
		descs[i] = api.ChunkDesc{Hash: hex.EncodeToString(sum[:]), Size: int64(len(c))}
		stream = append(stream, c...)
	}

	// Mark chunk 0 (and its duplicate chunk 2) + chunk 3 missing; chunk 1 present.
	missing := map[string]bool{
		descs[0].Hash: true,
		descs[3].Hash: true,
	}
	var uploaded []string
	w := &sliceChunkWriter{
		descs:   descs,
		missing: missing,
		queued:  make(map[string]bool),
		hasher:  sha256.New(),
		onMissing: func(desc api.ChunkDesc, raw []byte) error {
			defer releaseChunkBuf(raw)
			sum := sha256.Sum256(raw)
			if hex.EncodeToString(sum[:]) != desc.Hash {
				t.Errorf("uploaded chunk payload mismatch for %s", desc.Hash)
			}
			uploaded = append(uploaded, desc.Hash)
			return nil
		},
	}
	defer w.cleanup()

	// Feed awkward fragment sizes that straddle every chunk boundary.
	for off := 0; off < len(stream); off += 333 {
		if _, err := w.Write(stream[off:min(off+333, len(stream))]); err != nil {
			t.Fatalf("Write at %d: %v", off, err)
		}
	}
	if err := w.finish(); err != nil {
		t.Fatalf("finish: %v", err)
	}
	if len(uploaded) != 2 || uploaded[0] != descs[0].Hash || uploaded[1] != descs[3].Hash {
		t.Fatalf(
			"uploaded = %v, want [%s, %s] (duplicate skipped)",
			uploaded,
			descs[0].Hash,
			descs[3].Hash,
		)
	}

	// Verify extra trailing byte fails.
	if _, err := w.Write([]byte("!")); err == nil {
		t.Fatal("expected error on trailing bytes past pass-1 length")
	}

	// Verify truncated stream fails on finish().
	wTrunc := &sliceChunkWriter{
		descs:   descs,
		missing: missing,
		queued:  make(map[string]bool),
		hasher:  sha256.New(),
		onMissing: func(_ api.ChunkDesc, raw []byte) error {
			releaseChunkBuf(raw)
			return nil
		},
	}
	defer wTrunc.cleanup()
	if _, err := wTrunc.Write(stream[:len(stream)-1]); err != nil {
		t.Fatalf("Write truncated: %v", err)
	}
	if err := wTrunc.finish(); err == nil {
		t.Fatal("expected error on truncated stream")
	}

	// Verify mutated present chunk fails hash check.
	mutated := bytes.Clone(stream)
	mutated[len(chunks[0])+10] ^= 0xff
	wMut := &sliceChunkWriter{
		descs:   descs,
		missing: missing,
		queued:  make(map[string]bool),
		hasher:  sha256.New(),
		onMissing: func(_ api.ChunkDesc, raw []byte) error {
			releaseChunkBuf(raw)
			return nil
		},
	}
	defer wMut.cleanup()
	if _, err := wMut.Write(mutated); err == nil {
		t.Fatal("expected error on mutated chunk between passes")
	}
}

func TestUploadSimpleBuffersSmallNarAcrossRetry(t *testing.T) {
	dir := t.TempDir()
	sample := filepath.Join(dir, "sample")
	if err := os.WriteFile(sample, []byte("small native nar"), 0o644); err != nil {
		t.Fatal(err)
	}
	var want bytes.Buffer
	if err := nix.DumpPath(context.Background(), &want, sample); err != nil {
		t.Fatal(err)
	}
	wantSum := sha256.Sum256(want.Bytes())
	wantHash := hex.EncodeToString(wantSum[:])

	attempts := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts++
		body, err := io.ReadAll(r.Body)
		_ = r.Body.Close()
		if err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		if !bytes.Equal(body, want.Bytes()) {
			t.Errorf("attempt %d: NAR payload mismatch", attempts)
		}
		if attempts == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"kind":"uploaded"}`)
	}))
	defer server.Close()

	p := Pusher{Client: api.New(server.URL, "token"), Cache: "test"}
	var sentEvents []int64
	_, err := p.uploadOne(
		context.Background(),
		nix.PathInfo{
			Path:    sample,
			NarHash: "sha256:" + wantHash,
			NarSize: int64(want.Len()),
		},
		func(n int64) { sentEvents = append(sentEvents, n) },
	)
	if err != nil {
		t.Fatalf("uploadOne: %v", err)
	}
	if attempts != 2 {
		t.Fatalf("attempts = %d, want 2", attempts)
	}
	// First attempt should not emit a redundant leading 0, retry should reset to 0.
	if len(sentEvents) == 0 || sentEvents[0] == 0 {
		t.Fatalf("unexpected sent events: %v", sentEvents)
	}
}

func TestLimitedBufferWriterCapsGrowth(t *testing.T) {
	var buf bytes.Buffer
	w := &limitedBufferWriter{buf: &buf, limit: 8}
	if _, err := w.Write([]byte("12345678")); err != nil {
		t.Fatalf("exact limit write failed: %v", err)
	}
	if _, err := w.Write([]byte("9")); err == nil {
		t.Fatal("expected error when write exceeds registered NarSize limit")
	}
}

func TestUploadSimplePrecompressedZstd(t *testing.T) {
	dir := t.TempDir()
	sample := filepath.Join(dir, "compressible")
	// 128 KiB of highly compressible content so wire size << logical NAR size.
	if err := os.WriteFile(
		sample,
		bytes.Repeat([]byte("nimbus-zstd-payload-"), 6400),
		0o644,
	); err != nil {
		t.Fatal(err)
	}
	var rawNar bytes.Buffer
	if err := nix.DumpPath(context.Background(), &rawNar, sample); err != nil {
		t.Fatal(err)
	}
	rawSum := sha256.Sum256(rawNar.Bytes())
	rawHash := hex.EncodeToString(rawSum[:])

	var wireLen int64
	attempts := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/_api/v1/get-missing-paths":
			w.Header().Set("X-Nimbus-Upload-Compression", "zstd")
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"missing_paths":["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}`)
		case "/_api/v1/upload-path":
			attempts++
			if got := r.Header.Get("X-Nimbus-Nar-Compression"); got != "zstd" {
				t.Errorf("X-Nimbus-Nar-Compression = %q, want zstd", got)
			}
			wireBytes, err := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if err != nil {
				t.Error(err)
				w.WriteHeader(500)
				return
			}
			wireLen = int64(len(wireBytes))
			if r.ContentLength != wireLen {
				t.Errorf("Content-Length = %d, want %d", r.ContentLength, wireLen)
			}
			zr, err := zstd.NewReader(bytes.NewReader(wireBytes))
			if err != nil {
				t.Errorf("zstd.NewReader: %v", err)
				w.WriteHeader(400)
				return
			}
			decompressed, err := io.ReadAll(zr)
			zr.Close()
			if err != nil || !bytes.Equal(decompressed, rawNar.Bytes()) {
				t.Errorf("decompressed NAR mismatch (err=%v, len=%d)", err, len(decompressed))
				w.WriteHeader(400)
				return
			}
			if attempts == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"kind":"uploaded"}`)
		default:
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()

	client := api.New(server.URL, "token")
	if _, err := client.GetMissingPaths(
		context.Background(),
		"test",
		[]string{strings.Repeat("a", 32)},
		false,
	); err != nil {
		t.Fatal(err)
	}
	p := Pusher{Client: client, Cache: "test"}
	var lastSent int64
	_, err := p.uploadOne(
		context.Background(),
		nix.PathInfo{
			Path:    sample,
			NarHash: "sha256:" + rawHash,
			NarSize: int64(rawNar.Len()),
		},
		func(n int64) { lastSent = n },
	)
	if err != nil {
		t.Fatalf("uploadOne: %v", err)
	}
	if attempts != 2 {
		t.Fatalf("attempts = %d, want 2 (retry succeeded)", attempts)
	}
	if wireLen >= int64(rawNar.Len())/10 {
		t.Fatalf("expected strong zstd compression: wire=%d, raw=%d", wireLen, rawNar.Len())
	}
	if lastSent != int64(rawNar.Len()) {
		t.Fatalf("lastSent = %d, want logical NAR size %d", lastSent, rawNar.Len())
	}
}

func TestUploadSimplePrecompressedFallsBackToRawOnMixedWorkerRollout(t *testing.T) {
	dir := t.TempDir()
	sample := filepath.Join(dir, "rollout")
	if err := os.WriteFile(sample, bytes.Repeat([]byte("rollout-test-"), 200), 0o644); err != nil {
		t.Fatal(err)
	}
	var rawNar bytes.Buffer
	if err := nix.DumpPath(context.Background(), &rawNar, sample); err != nil {
		t.Fatal(err)
	}
	rawSum := sha256.Sum256(rawNar.Bytes())
	rawHash := hex.EncodeToString(rawSum[:])

	sawZstd, sawRaw := 0, 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/_api/v1/get-missing-paths":
			// Simulate new Worker advertising zstd during discovery.
			w.Header().Set("X-Nimbus-Upload-Compression", "zstd")
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"missing_paths":["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]}`)
		case "/_api/v1/upload-path":
			body, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if r.Header.Get("X-Nimbus-Nar-Compression") == "zstd" {
				// Simulate older Worker ignoring the header and rejecting hash mismatch.
				sawZstd++
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(
					w,
					`{"message":"NAR hash mismatch: expected `+rawHash+`, got 0000"}`,
				)
				return
			}
			sawRaw++
			if !bytes.Equal(body, rawNar.Bytes()) {
				t.Errorf("fallback raw payload mismatch")
				w.WriteHeader(400)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"kind":"uploaded"}`)
		default:
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()

	client := api.New(server.URL, "token")
	if _, err := client.GetMissingPaths(
		context.Background(),
		"test",
		[]string{strings.Repeat("b", 32)},
		false,
	); err != nil {
		t.Fatal(err)
	}
	p := Pusher{Client: client, Cache: "test"}
	if _, err := p.uploadOne(
		context.Background(),
		nix.PathInfo{
			Path:    sample,
			NarHash: "sha256:" + rawHash,
			NarSize: int64(rawNar.Len()),
		},
		func(int64) {},
	); err != nil {
		t.Fatalf("uploadOne rollout fallback failed: %v", err)
	}
	if sawZstd != 1 || sawRaw != 1 {
		t.Fatalf("sawZstd=%d sawRaw=%d, want 1 and 1", sawZstd, sawRaw)
	}
}
