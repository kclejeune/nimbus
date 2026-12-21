package nix

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Regression test for pushing paths with entries whose names start with "..".
// go-nix's NAR writer choked on Mercurial's bin/..hg-wrapped-wrapped; DumpPath
// defers to nix-store --dump, which must both succeed and produce bytes whose
// hash matches Nix's own NAR hash of the path.
func TestDumpPathDoubleDotEntryName(t *testing.T) {
	for _, bin := range []string{"nix-store", "nix-hash"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("%s not available", bin)
		}
	}

	// nix-store --dump refuses symlinked ancestors (macOS /var -> /private/var).
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{
		"bin/..hg-wrapped-wrapped": "#!/bin/sh\nexec hg \"$@\"\n",
		"bin/.hg-wrapped":          "wrapper\n",
		"bin/hg":                   "outer\n",
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	var buf bytes.Buffer
	if err := DumpPath(context.Background(), &buf, dir); err != nil {
		t.Fatalf("DumpPath: %v", err)
	}

	sum := sha256.Sum256(buf.Bytes())
	got := hex.EncodeToString(sum[:])

	out, err := exec.Command("nix-hash", "--type", "sha256", "--base16", dir).Output()
	if err != nil {
		t.Fatalf("nix-hash: %v", err)
	}
	want := strings.TrimSpace(string(out))
	if got != want {
		t.Errorf("NAR hash mismatch: DumpPath output %s, nix-hash reports %s", got, want)
	}
}

func TestParseRawPathInfosBothShapesAndNull(t *testing.T) {
	arrJSON := []byte(
		`[{"path":"/nix/store/aaa-one","narHash":"sha256:0000000000000000000000000000000000000000000000000000000000000000","narSize":42}]`,
	)
	raws, err := parseRawPathInfos(arrJSON)
	if err != nil || len(raws) != 1 || raws[0].Path != "/nix/store/aaa-one" ||
		raws[0].NarSize != 42 {
		t.Fatalf("array parse: raws=%+v err=%v", raws, err)
	}

	mapJSON := []byte(
		` { "/nix/store/bbb-two": {"narHash":"sha256:1111111111111111111111111111111111111111111111111111111111111111","narSize":99}, "/nix/store/ccc-missing": null } `,
	)
	raws, err = parseRawPathInfos(mapJSON)
	if err != nil || len(raws) != 2 {
		t.Fatalf("map parse: raws=%+v err=%v", raws, err)
	}
	sawValid, sawNull := false, false
	for _, r := range raws {
		switch r.Path {
		case "/nix/store/bbb-two":
			sawValid = r.NarSize == 99 && r.Valid == nil
		case "/nix/store/ccc-missing":
			sawNull = r.Valid != nil && !*r.Valid
		}
	}
	if !sawValid || !sawNull {
		t.Fatalf("unexpected map parse entries: %+v", raws)
	}
}

func TestBatchPathArgsBoundsArgvBytes(t *testing.T) {
	paths := make([]string, 2048)
	for i := range paths {
		paths[i] = "/nix/store/" + strings.Repeat("a", 32) + "-" + strings.Repeat("x", 120)
	}
	batches := batchPathArgs(paths)
	if len(batches) < 2 {
		t.Fatalf("expected byte-bounded split for 2048 long paths, got %d batch(es)", len(batches))
	}
	total := 0
	for bi, batch := range batches {
		bytes := 0
		for _, p := range batch {
			bytes += len(p) + 16
		}
		if bytes > nixArgMaxBytes {
			t.Fatalf("batch %d exceeded nixArgMaxBytes (%d > %d)", bi, bytes, nixArgMaxBytes)
		}
		total += len(batch)
	}
	if total != len(paths) {
		t.Fatalf("lost paths across batches: got %d, want %d", total, len(paths))
	}
}
