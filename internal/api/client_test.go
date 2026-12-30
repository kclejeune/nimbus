package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestMissingPathsBatches(t *testing.T) {
	var sizes []int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Cache  string   `json:"cache"`
			Hashes []string `json:"store_path_hashes"`
			Ignore bool     `json:"ignore_upstream_cache_filter"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		if r.URL.Path != "/_api/v1/get-missing-paths" || body.Cache != "test" || !body.Ignore {
			t.Error("batch lost request options")
		}
		sizes = append(sizes, len(body.Hashes))
		if err := json.NewEncoder(w).
			Encode(map[string]any{"missing_paths": body.Hashes}); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	hashes := make([]string, 20_001)
	for i := range hashes {
		hashes[i] = fmt.Sprintf("%032x", i)
	}
	got, err := New(server.URL, "").GetMissingPaths(t.Context(), "test", hashes, true)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, hashes) || !slices.Equal(sizes, []int{10_000, 10_000, 1}) {
		t.Fatalf("batching lost paths or exceeded limit: sizes=%v, paths=%d", sizes, len(got))
	}
}

func TestHTMLForbiddenIsNotReportedAsTokenPermissionFailure(t *testing.T) {
	for _, contentType := range []string{"text/html; charset=UTF-8", ""} {
		res := httptest.NewRecorder()
		res.Header().Set("Content-Type", contentType)
		res.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(res, "<!DOCTYPE html>\n<html>Blocked by firewall</html>")
		err := decodeOrError(res.Result(), nil, 1)
		var apiErr *Error
		if !errors.As(err, &apiErr) || apiErr.AuthFailure() {
			t.Fatalf("HTML block classified as credential failure: %v", err)
		}
		if !strings.Contains(err.Error(), "firewall/access policy") ||
			strings.Contains(err.Error(), "token lacks permission") {
			t.Fatalf("misleading error: %v", err)
		}
	}
	res := httptest.NewRecorder()
	res.Header().Set("Content-Type", "application/json")
	res.WriteHeader(http.StatusForbidden)
	_, _ = io.WriteString(res, `{"message":"Permission denied: push"}`)
	var apiErr *Error
	err := decodeOrError(res.Result(), nil, 1)
	if !errors.As(err, &apiErr) || !apiErr.AuthFailure() ||
		!strings.Contains(err.Error(), "token lacks permission") {
		t.Fatalf("lost JSON credential failure: %v", err)
	}
}

func TestMaintenanceChecksDoNotCollapseUnverifiedIntoMissing(t *testing.T) {
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		var body struct {
			Hashes []string `json:"hashes"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if r.URL.Path != "/_api/v1/cache-integrity/test/check" {
			t.Errorf("wrong route %s", r.URL.Path)
		}
		result := ReferenceStatus{Unverified: []string{"uncertain"}}
		if calls == 1 {
			result.Missing = []string{"missing"}
		} else if !slices.Equal(body.Hashes, []string{"uncertain"}) {
			t.Errorf("rechecked proven misses: %v", body.Hashes)
		}
		_ = json.NewEncoder(w).Encode(result)
	}))
	defer server.Close()
	result, err := New(
		server.URL,
		"",
	).CheckReferences(t.Context(), "test", []string{"missing", "uncertain"})
	if err != nil || !slices.Equal(result.Missing, []string{"missing"}) ||
		!slices.Equal(result.Unverified, []string{"uncertain"}) ||
		calls != 4 {
		t.Fatalf("lost uncertainty: %+v calls=%d err=%v", result, calls, err)
	}
}

func TestPurgeRetriesKeepTheOperationReceipt(t *testing.T) {
	var ids []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ID string `json:"id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		ids = append(ids, body.ID)
		if len(ids) == 1 {
			w.WriteHeader(503)
			return
		}
		_ = json.NewEncoder(w).Encode(PurgeResult{Removed: 7})
	}))
	defer server.Close()
	result, err := New(
		server.URL,
		"",
	).ApplyPurge(t.Context(), "test", "fixed-receipt", []string{"missing"}, nil)
	if err != nil || result.Removed != 7 ||
		!slices.Equal(ids, []string{"fixed-receipt", "fixed-receipt"}) {
		t.Fatalf("unsafe retry: ids=%v result=%+v err=%v", ids, result, err)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestUnsafePostIsNotReplayed(t *testing.T) {
	for _, path := range []string{"/_api/v1/tokens", "/_api/v1/cli/device", "/_api/v1/cache-config/x/rename"} {
		t.Run(path, func(t *testing.T) {
			calls := 0
			c := &Client{
				hc: &http.Client{
					Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
						calls++
						return &http.Response{
							StatusCode: 503,
							Header:     make(http.Header),
							Body:       http.NoBody,
							Request:    r,
						}, nil
					}),
				},
			}
			req, err := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				"https://cache.test"+path,
				nil,
			)
			if err != nil {
				t.Fatal(err)
			}
			res, attempts, err := c.do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			if calls != 1 || attempts != 1 {
				t.Fatalf("unsafe operation replayed %d times", calls)
			}
		})
	}
}

func TestCancelledRetryDoesNotOpenReplacementBody(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	c := &Client{
		hc: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			cancel()
			return &http.Response{
				StatusCode: 503,
				Header:     make(http.Header),
				Body:       http.NoBody,
				Request:    r,
			}, nil
		})},
	}
	req, err := http.NewRequestWithContext(
		ctx,
		http.MethodPut,
		"https://cache.test/_api/v1/upload-path",
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	opened := 0
	req.GetBody = func() (io.ReadCloser, error) { opened++; return http.NoBody, nil }
	_, _, err = c.do(req)
	if !errors.Is(err, context.Canceled) || opened != 0 {
		t.Fatalf("error=%v replacement bodies=%d", err, opened)
	}
}

func TestRetryAfterFloor(t *testing.T) {
	for _, value := range []string{"60", "999999999999"} {
		got, _ := retryAfter(&http.Response{Header: http.Header{"Retry-After": {value}}})
		if got < time.Minute {
			t.Fatalf("Retry-After %s shortened to %v", value, got)
		}
	}
}

func TestChunkQueryWorkerCompatibility(t *testing.T) {
	for _, tc := range []struct {
		name      string
		body      string
		wantError bool
	}{
		{"old worker", `{"kind":"pending","missing_chunk_hashes":["hash"]}`, true},
		{"old worker with cached chunks", `{"kind":"pending","missing_chunk_hashes":[]}`, true},
		{"null proofs", `{"kind":"pending","proofs":null}`, true},
		{"new worker needs bytes", `{"kind":"pending","missing_chunk_hashes":["hash"],"proofs":{}}`, false},
		{"new worker grants receipt", `{"kind":"pending","missing_chunk_hashes":[],"proofs":{"hash":"receipt"}}`, false},
		{"already attached", `{"kind":"deduplicated"}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := New("https://cache.test", "")
			c.hc.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method != http.MethodPost || r.URL.Path != "/_api/v1/upload-path/chunks" {
					t.Fatalf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				return &http.Response{
					StatusCode: 200,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader(tc.body)),
					Request:    r,
				}, nil
			})
			got, err := c.QueryChunks(
				t.Context(),
				&NarInfo{Cache: "test"},
				3,
				[]ChunkDesc{{Hash: "hash", Size: 3}},
			)
			if tc.wantError {
				if err == nil || !strings.Contains(err.Error(), "upgrade the nimbus Worker") ||
					got != nil {
					t.Fatalf(
						"expected actionable compatibility error, got result=%v err=%v",
						got,
						err,
					)
				}
			} else if err != nil || got == nil {
				t.Fatalf("compatible query rejected: %v", err)
			}
		})
	}
}

func TestChunkQueryRejectsIncompleteResponses(t *testing.T) {
	for _, body := range []string{
		`{}`,
		`{"kind":"unknown","proofs":{}}`,
		`{"kind":"pending","missing_chunk_hashes":[],"proofs":{}}`,
		`{"kind":"pending","missing_chunk_hashes":[],"proofs":{"hash":""}}`,
		`{"kind":"pending","missing_chunk_hashes":["other"],"proofs":{}}`,
	} {
		t.Run(body, func(t *testing.T) {
			c := New("https://cache.test", "")
			c.hc.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: 200,
					Header:     make(http.Header),
					Body:       io.NopCloser(strings.NewReader(body)),
					Request:    r,
				}, nil
			})
			got, err := c.QueryChunks(
				t.Context(),
				&NarInfo{Cache: "test"},
				3,
				[]ChunkDesc{{Hash: "hash", Size: 3}},
			)
			if err == nil || got != nil {
				t.Fatalf("accepted incomplete response: result=%v err=%v", got, err)
			}
		})
	}
}

func TestChunkUploadRequiresAndReturnsPossessionReceipt(t *testing.T) {
	for _, proof := range []string{"", "signed-receipt"} {
		t.Run(proof, func(t *testing.T) {
			c := New("https://cache.test", "")
			c.hc.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.Method != http.MethodPut || r.URL.Query().Get("cache") != "destination" {
					t.Fatal("chunk upload lost its cache scope")
				}
				body, err := json.Marshal(map[string]string{"proof": proof})
				if err != nil {
					t.Fatal(err)
				}
				return &http.Response{
					StatusCode: 200,
					Header:     make(http.Header),
					Body:       io.NopCloser(bytes.NewReader(body)),
					Request:    r,
				}, nil
			})
			got, err := c.UploadChunk(t.Context(), "destination", "hash", []byte("compressed"))
			if proof == "" {
				if err == nil {
					t.Fatal("accepted missing receipt")
				}
				return
			}
			if err != nil || got != proof {
				t.Fatalf("receipt=%q err=%v", got, err)
			}
		})
	}
}

func TestMarkedPostReplays(t *testing.T) {
	calls := 0
	c := &Client{
		hc: &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				status := 503
				if calls == 2 {
					status = 200
				}
				return &http.Response{
					StatusCode: status,
					Header:     make(http.Header),
					Body:       http.NoBody,
					Request:    r,
				}, nil
			}),
		},
	}
	req, err := http.NewRequestWithContext(
		withReplay(t.Context()),
		http.MethodPost,
		"https://cache.test/prefix/_api/v1/get-missing-paths",
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	res, attempts, err := c.do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 || attempts != 2 {
		t.Fatalf("status=%d attempts=%d", res.StatusCode, attempts)
	}
}

func TestDeferredPathsAreRequeriedBeforeBeingPushed(t *testing.T) {
	var queries [][]string
	c := New("https://cache.test", "")
	c.hc.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var body struct {
			Hashes []string `json:"store_path_hashes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		queries = append(queries, body.Hashes)
		var out map[string][]string
		switch len(queries) {
		case 1:
			// b was not probed in time: reported missing for attic clients,
			// deferred for ours.
			out = map[string][]string{"missing_paths": {"a", "b"}, "deferred_paths": {"b"}}
		default:
			out = map[string][]string{"missing_paths": {}}
		}
		data, err := json.Marshal(out)
		if err != nil {
			t.Fatal(err)
		}
		return &http.Response{
			StatusCode: 200,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(bytes.NewReader(data)),
			Request:    r,
		}, nil
	})
	missing, err := c.GetMissingPaths(t.Context(), "cache", []string{"a", "b", "c"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(missing, []string{"a"}) || len(queries) != 2 ||
		!slices.Equal(queries[1], []string{"b"}) {
		t.Fatalf("missing=%v queries=%v", missing, queries)
	}
}

func TestDeferredRetriesRespectBatchLimit(t *testing.T) {
	var sizes []int
	c := New("https://cache.test", "")
	c.hc.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var body struct {
			Hashes []string `json:"store_path_hashes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		sizes = append(sizes, len(body.Hashes))
		out := map[string][]string{"missing_paths": body.Hashes}
		// The first round defers everything it was asked about.
		if len(sizes) <= 3 {
			out["deferred_paths"] = body.Hashes
		}
		data, err := json.Marshal(out)
		if err != nil {
			t.Fatal(err)
		}
		return &http.Response{
			StatusCode: 200,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(bytes.NewReader(data)),
			Request:    r,
		}, nil
	})
	hashes := make([]string, 20_001)
	for i := range hashes {
		hashes[i] = fmt.Sprintf("h%05d", i)
	}
	missing, err := c.GetMissingPaths(t.Context(), "cache", hashes, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(missing) != len(hashes) {
		t.Fatalf("lost paths: %d", len(missing))
	}
	for _, n := range sizes {
		if n > 10_000 {
			t.Fatalf("retry batch exceeded the server limit: %v", sizes)
		}
	}
	if len(sizes) != 6 {
		t.Fatalf("expected 3 initial + 3 retry requests, got %v", sizes)
	}
}

func TestUploadPathDefersBodyUntilAdmitted(t *testing.T) {
	c := New("https://cache.test", "tok")
	// Pause the upload gate for a long cooldown, then cancel the upload context
	// before admission is possible: nar() must never be invoked.
	c.uploads.backoff(time.Minute)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	opened := 0
	_, err := c.UploadPath(ctx, &NarInfo{Cache: "test"}, func() (io.ReadCloser, error) {
		opened++
		return http.NoBody, nil
	}, 0)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if opened != 0 {
		t.Fatalf("nar() opened %d times before uploadGate admission, want 0", opened)
	}
}

func TestCheckReferencesParallelBatchesPreserveOrder(t *testing.T) {
	hashes := make([]string, 350)
	for i := range hashes {
		hashes[i] = fmt.Sprintf("%032d", i)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Hashes []string `json:"hashes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		var res ReferenceStatus
		for _, h := range body.Hashes {
			if strings.HasSuffix(h, "0") {
				res.Missing = append(res.Missing, h)
			}
		}
		_ = json.NewEncoder(w).Encode(res)
	}))
	defer server.Close()

	got, err := New(server.URL, "tok").CheckReferences(t.Context(), "test", hashes)
	if err != nil {
		t.Fatal(err)
	}
	var want []string
	for _, h := range hashes {
		if strings.HasSuffix(h, "0") {
			want = append(want, h)
		}
	}
	if !slices.Equal(got.Missing, want) {
		t.Fatalf("missing order mismatch: got %d items, want %d", len(got.Missing), len(want))
	}
}

func TestGetMissingPathsRecordsZstdUploadCapability(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Cache  string   `json:"cache"`
			Hashes []string `json:"store_path_hashes"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Cache == "zstd-cache" {
			w.Header().Set("X-Nimbus-Upload-Compression", "zstd")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"missing_paths": body.Hashes})
	}))
	defer server.Close()

	c := New(server.URL, "tok")
	if c.SupportsZstdUpload("zstd-cache") {
		t.Fatal("expected false before GetMissingPaths")
	}
	if _, err := c.GetMissingPaths(t.Context(), "zstd-cache", []string{"a"}, false); err != nil {
		t.Fatal(err)
	}
	if !c.SupportsZstdUpload("zstd-cache") {
		t.Fatal("expected zstd-cache to advertise zstd upload support")
	}
	if _, err := c.GetMissingPaths(t.Context(), "plain-cache", []string{"a"}, false); err != nil {
		t.Fatal(err)
	}
	if c.SupportsZstdUpload("plain-cache") {
		t.Fatal("expected plain-cache not to advertise zstd upload support")
	}
}

func TestUserAgentOnAllRequests(t *testing.T) {
	old := UserAgent
	defer func() { UserAgent = old }()
	UserAgent = "nimbus/1.2.3 (commit abc123)"
	for _, method := range []string{"GET", "PUT", "POST", "DELETE", "PATCH"} {
		req, err := New("https://cache.test", "").newRequest(t.Context(), method, "/", nil)
		if err != nil || req.UserAgent() != UserAgent {
			t.Fatalf("%s: %v %v", method, req, err)
		}
	}
}

func TestChunkSupportAcrossPreflight(t *testing.T) {
	for _, n := range []int{1, missingPathsBatch + 1} {
		c := New("https://cache.test", "")
		calls := 0
		c.hc.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			h := make(http.Header)
			body := `{"missing_paths":["a"]}`
			if calls == 1 {
				h.Set("X-Nimbus-Chunk-Upload", "proofs-v1")
				if n == 1 {
					body = `{"missing_paths":["a"],"deferred_paths":["a"]}`
				}
			}
			return &http.Response{
				StatusCode: 200,
				Header:     h,
				Body:       io.NopCloser(strings.NewReader(body)),
				Request:    r,
			}, nil
		})
		_, err := c.GetMissingPaths(t.Context(), "test", make([]string, n), false)
		if err != nil || calls != 2 || !c.SupportsChunks("test") {
			t.Fatalf("mixed preflight: %v, calls=%d", err, calls)
		}
		_, err = c.GetMissingPaths(t.Context(), "test", []string{"a"}, false)
		if err != nil || c.SupportsChunks("test") {
			t.Fatal("stale capabilities", err)
		}
	}
}
