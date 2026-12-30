package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/kclejeune/nimbus/internal/api"
)

func TestPurgePlansByDefaultAndExcludesUnverifiedAndProtectedPaths(t *testing.T) {
	for _, apply := range []bool{false, true} {
		t.Run(fmt.Sprint("apply=", apply), func(t *testing.T) {
			missing, unknown := strings.Repeat("9", 32), strings.Repeat("8", 32)
			target := func(id int64, blocked int) api.PurgeTarget {
				return api.PurgeTarget{
					ID:        id,
					Hash:      fmt.Sprintf("%032d", id),
					StorePath: fmt.Sprintf("/nix/store/%032d-path", id),
					NarID:     id,
					CreatedAt: "2026-07-01T00:00:00Z",
					Blocked:   blocked,
				}
			}
			applications, replays := 0, 0
			server := httptest.NewServer(
				http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/_api/v1/cache-integrity/test":
						_ = json.NewEncoder(w).
							Encode(api.IntegrityPage{References: []api.UncoveredReference{{Hash: missing, StorePath: "/nix/store/" + missing + "-missing"}, {Hash: unknown, StorePath: "/nix/store/" + unknown + "-unknown"}}})
					case "/_api/v1/cache-integrity/test/check":
						var body struct {
							Hashes []string `json:"hashes"`
						}
						_ = json.NewDecoder(r.Body).Decode(&body)
						result := api.ReferenceStatus{}
						for _, h := range body.Hashes {
							if h == missing {
								result.Missing = append(result.Missing, h)
							} else {
								result.Unverified = append(result.Unverified, h)
							}
						}
						_ = json.NewEncoder(w).Encode(result)
					case "/_api/v1/cache-integrity/test/purge-plan":
						var body struct {
							Hashes []string `json:"hashes"`
							After  int64    `json:"after"`
						}
						_ = json.NewDecoder(r.Body).Decode(&body)
						if !reflect.DeepEqual(body.Hashes, []string{missing}) {
							t.Errorf("unverified hash entered purge plan: %v", body.Hashes)
						}
						page := api.PurgePlan{
							Objects:    []api.PurgeTarget{target(1, 0)},
							NextCursor: 1,
						}
						if body.After == 1 {
							page = api.PurgePlan{Objects: []api.PurgeTarget{target(2, 1)}}
						}
						_ = json.NewEncoder(w).Encode(page)
					case "/_api/v1/cache-integrity/test/purge-replay":
						replays++
						_ = json.NewEncoder(w).Encode(map[string]int{"pending": 0})
					case "/_api/v1/cache-integrity/test/purge-apply":
						applications++
						var body struct {
							ID      string            `json:"id"`
							Hashes  []string          `json:"hashes"`
							Targets []api.PurgeTarget `json:"targets"`
						}
						_ = json.NewDecoder(r.Body).Decode(&body)
						if len(body.ID) != 36 ||
							!reflect.DeepEqual(body.Hashes, []string{missing}) ||
							len(body.Targets) != 1 ||
							body.Targets[0].ID != 1 ||
							body.Targets[0].StorePath != "" {
							t.Errorf("unsafe application body: %+v", body)
						}
						_ = json.NewEncoder(w).
							Encode(api.PurgeResult{Removed: 1, PendingPurge: true})
					default:
						t.Errorf("unexpected request %s", r.URL.Path)
						w.WriteHeader(404)
					}
				}),
			)
			defer server.Close()
			var out, progress bytes.Buffer
			err := (closurePurger{client: api.New(server.URL, "token"), cache: "test", out: &out, progress: &progress}).run(
				t.Context(),
				apply,
			)
			if err != nil {
				t.Fatal(err)
			}
			want := 0
			if apply {
				want = 1
			}
			if applications != want || replays != want {
				t.Fatalf("mutation counts: apply=%d, replay=%d", applications, replays)
			}
			for _, text := range []string{"1 unverified dependencies excluded", "1 paths to remove; 1 protected"} {
				if !strings.Contains(out.String(), text) {
					t.Fatalf("missing plan detail %q: %s", text, out.String())
				}
			}
			if apply && !strings.Contains(out.String(), "durably queued") {
				t.Fatalf("lost pending invalidation status: %s", out.String())
			}
			if !apply && !strings.Contains(out.String(), "Plan only") {
				t.Fatalf("default mode did not show plan: %s", out.String())
			}
			if !strings.Contains(progress.String(), "Verifying upstream coverage") ||
				strings.Contains(progress.String(), "\x1b") {
				t.Fatalf("invalid piped progress: %q", progress.String())
			}
		})
	}
}

func TestPurgeParallelPlanningPreservesOrder(t *testing.T) {
	const total = 250
	refs := make([]api.UncoveredReference, total)
	for i := range total {
		h := fmt.Sprintf("%032d", i+1)
		refs[i] = api.UncoveredReference{Hash: h, StorePath: "/nix/store/" + h + "-dep"}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/_api/v1/cache-integrity/test":
			_ = json.NewEncoder(w).Encode(api.IntegrityPage{References: refs})
		case "/_api/v1/cache-integrity/test/check":
			var body struct {
				Hashes []string `json:"hashes"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(api.ReferenceStatus{Missing: body.Hashes})
		case "/_api/v1/cache-integrity/test/purge-plan":
			var body struct {
				Hashes []string `json:"hashes"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			var objs []api.PurgeTarget
			for _, h := range body.Hashes {
				var id int64
				_, _ = fmt.Sscanf(h, "%d", &id)
				objs = append(objs, api.PurgeTarget{
					ID:        id,
					Hash:      h,
					StorePath: "/nix/store/" + h + "-dep",
					NarID:     id,
					CreatedAt: "2026-07-01T00:00:00Z",
				})
			}
			_ = json.NewEncoder(w).Encode(api.PurgePlan{Objects: objs})
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()

	var out, progress bytes.Buffer
	err := (closurePurger{
		client:   api.New(server.URL, "token"),
		cache:    "test",
		out:      &out,
		progress: &progress,
	}).run(t.Context(), false)
	if err != nil {
		t.Fatal(err)
	}
	var gotOrder []string
	for line := range strings.SplitSeq(out.String(), "\n") {
		if rest, ok := strings.CutPrefix(line, "remove\t"); ok {
			gotOrder = append(gotOrder, rest)
		}
	}
	if len(gotOrder) != total {
		t.Fatalf("planned %d paths, want %d", len(gotOrder), total)
	}
	for i, want := range refs {
		if gotOrder[i] != want.StorePath {
			t.Fatalf("order mismatch at %d: got %s, want %s", i, gotOrder[i], want.StorePath)
		}
	}
}

func TestScopedPurgePlan(t *testing.T) {
	hash := strings.Repeat("a", 32)
	var out bytes.Buffer
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Hashes []string `json:"hashes"`
		}
		if err := json.NewDecoder(r.Body).
			Decode(&body); err != nil ||
			!reflect.DeepEqual(body.Hashes, []string{hash}) {
			t.Errorf("unexpected request %v %v", body, err)
		}
		switch r.URL.Path {
		case "/_api/v1/cache-integrity/test/check":
			_ = json.NewEncoder(w).Encode(api.ReferenceStatus{Missing: []string{hash}})
		case "/_api/v1/cache-integrity/test/purge-plan":
			_ = json.NewEncoder(w).
				Encode(api.PurgePlan{Objects: []api.PurgeTarget{{ID: 1, NarID: 2, Hash: hash, StorePath: "/nix/store/" + hash + "-test"}}})
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	}))
	defer server.Close()
	r := closurePurger{reference: hash, cache: "test", client: api.New(server.URL, ""), out: &out}
	if err := r.run(
		t.Context(),
		false,
	); err != nil ||
		!strings.Contains(out.String(), "1 paths to remove") {
		t.Fatalf("%v %s", err, out.String())
	}
}

func TestScopedApply(t *testing.T) {
	hash := strings.Repeat("a", 32)
	if referenceHash.MatchString("") || referenceHash.MatchString(hash+"a") ||
		referenceHash.MatchString(strings.Repeat("e", 32)) ||
		!referenceHash.MatchString(hash) {
		t.Fatal("invalid hash validation")
	}
	for _, status := range []string{"missing", "unverified", "covered"} {
		t.Run(status, func(t *testing.T) {
			var out bytes.Buffer
			applied := false
			server := httptest.NewServer(
				http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					var body struct {
						Hashes  []string          `json:"hashes"`
						Targets []api.PurgeTarget `json:"targets"`
					}
					if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
						t.Error(err)
					}
					if !strings.HasSuffix(r.URL.Path, "/purge-replay") &&
						!reflect.DeepEqual(body.Hashes, []string{hash}) {
						t.Error(body.Hashes)
					}
					if strings.HasSuffix(r.URL.Path, "/check") {
						_ = json.NewEncoder(w).Encode(map[string][]string{status: {hash}})
						return
					}
					if status != "missing" {
						t.Errorf("unexpected %s", r.URL.Path)
					}
					switch r.URL.Path {
					case "/_api/v1/cache-integrity/test/purge-plan":
						_ = json.NewEncoder(w).
							Encode(api.PurgePlan{Objects: []api.PurgeTarget{{ID: 1, NarID: 1, Hash: hash, StorePath: "/nix/store/" + hash + "-one"}, {ID: 2, NarID: 2, Hash: hash, StorePath: "/nix/store/" + hash + "-two", Blocked: 1}}})
					case "/_api/v1/cache-integrity/test/purge-replay":
						fmt.Fprint(w, "{}")
					case "/_api/v1/cache-integrity/test/purge-apply":
						if len(body.Targets) != 1 || body.Targets[0].ID != 1 {
							t.Error(body.Targets)
						}
						applied = true
						fmt.Fprint(w, `{"removed":1}`)
					default:
						t.Error(r.URL.Path)
					}
				}),
			)
			defer server.Close()
			r := closurePurger{
				reference: hash,
				cache:     "test",
				client:    api.New(server.URL, ""),
				out:       &out,
			}
			err := r.run(t.Context(), true)
			if status == "unverified" {
				if err == nil || !strings.Contains(err.Error(), "could not be verified") ||
					applied {
					t.Fatalf("%v %s", err, out.String())
				}
				return
			}
			if err != nil || applied != (status == "missing") || out.Len() == 0 ||
				(status == "covered" && !strings.Contains(out.String(), "not reported missing")) {
				t.Fatalf("%v %s", err, out.String())
			}
		})
	}
}
