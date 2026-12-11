package nix

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func assertMatchesNixStoreDump(t *testing.T, target string) {
	t.Helper()
	if _, err := exec.LookPath("nix-store"); err != nil {
		t.Skip("nix-store not available")
	}

	var got, want bytes.Buffer
	info, err := os.Lstat(target)
	if err != nil {
		t.Fatalf("lstat %s: %v", target, err)
	}
	if err := dumpPathNative(context.Background(), &got, target, info); err != nil {
		t.Fatalf("dumpPathNative(%s): %v", target, err)
	}
	if err := dumpPathSubprocess(context.Background(), &want, target); err != nil {
		t.Fatalf("nix-store --dump %s: %v", target, err)
	}
	if !bytes.Equal(got.Bytes(), want.Bytes()) {
		t.Fatalf(
			"NAR mismatch for %s: native len=%d, nix-store len=%d",
			target,
			got.Len(),
			want.Len(),
		)
	}
}

func TestDumpPathNativeMatchesNixStoreDump(t *testing.T) {
	if _, err := exec.LookPath("nix-store"); err != nil {
		t.Skip("nix-store not available")
	}
	// nix-store --dump refuses symlinked ancestors (e.g. macOS /var -> /private/var).
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	t.Run("empty-file", func(t *testing.T) {
		p := filepath.Join(root, "empty")
		if err := os.WriteFile(p, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		assertMatchesNixStoreDump(t, p)
	})

	t.Run("padding-sizes", func(t *testing.T) {
		for _, n := range []int{1, 7, 8, 9, 15, 16, 17, narIOBufSize + 37} {
			p := filepath.Join(root, "pad")
			if err := os.WriteFile(p, bytes.Repeat([]byte("x"), n), 0o644); err != nil {
				t.Fatal(err)
			}
			assertMatchesNixStoreDump(t, p)
		}
	})

	t.Run("executable-bits", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			mode os.FileMode
		}{
			{"owner-exec", 0o755},
			{"owner-exec-only", 0o500},
			{"group-other-exec-no-owner", 0o611},
			{"plain", 0o644},
		} {
			p := filepath.Join(root, tc.name)
			if err := os.WriteFile(p, []byte("hello\n"), tc.mode); err != nil {
				t.Fatal(err)
			}
			// Re-apply mode explicitly so umask doesn't strip bits.
			if err := os.Chmod(p, tc.mode); err != nil {
				t.Fatal(err)
			}
			assertMatchesNixStoreDump(t, p)
		}
	})

	t.Run("top-level-symlink", func(t *testing.T) {
		p := filepath.Join(root, "top-link")
		if err := os.Symlink("../some/nonexistent/target", p); err != nil {
			t.Fatal(err)
		}
		assertMatchesNixStoreDump(t, p)
	})

	t.Run("complex-directory-tree", func(t *testing.T) {
		tree := filepath.Join(root, "tree")
		for _, d := range []string{
			"empty-dir",
			"bin",
			"A-upper",
			"a-lower",
			"_underscore",
			"-dash",
			"~tilde",
			"sub/nested/deep",
		} {
			if err := os.MkdirAll(filepath.Join(tree, d), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		files := []struct {
			rel  string
			body string
			mode os.FileMode
		}{
			{"bin/..hg-wrapped-wrapped", "#!/bin/sh\nexec hg\n", 0o755},
			{"bin/...", "triple dot\n", 0o644},
			{"bin/.hidden", "dotfile", 0o644},
			{"bin/hg", "outer", 0o755},
			{"sub/nested/deep/zero", "", 0o644},
			{"sub/nested/deep/odd", "12345", 0o611},
			{"sub/nested/deep/exact8", "12345678", 0o644},
			{"utf8-\xc3\xa9", "unicode name", 0o644},
		}
		for _, f := range files {
			p := filepath.Join(tree, f.rel)
			if err := os.WriteFile(p, []byte(f.body), f.mode); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(p, f.mode); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Symlink(
			"..hg-wrapped-wrapped",
			filepath.Join(tree, "bin/link-to-dotdot"),
		); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(
			"/nix/store/broken-target",
			filepath.Join(tree, "broken-link"),
		); err != nil {
			t.Fatal(err)
		}
		assertMatchesNixStoreDump(t, tree)
	})
}

func TestDumpPathNativeContextCancellation(t *testing.T) {
	p := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(p, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := DumpPath(ctx, io.Discard, p); err == nil {
		t.Fatal("expected context cancellation error")
	}
}

func TestDumpPathNativeCaseHack(t *testing.T) {
	if _, err := exec.LookPath("nix-store"); err != nil {
		t.Skip("nix-store not available")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "case-hack")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "Foo"), []byte("upper"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(dir, "foo~nix~case~hack~1"),
		[]byte("lower"),
		0o644,
	); err != nil {
		t.Fatal(err)
	}

	info, err := os.Lstat(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, enabled := range []bool{false, true} {
		opt := "false"
		if enabled {
			opt = "true"
		}
		var got, want bytes.Buffer
		e := enabled
		if err := dumpPathNativeWithOptions(context.Background(), &got, dir, info, &e); err != nil {
			t.Fatalf("use-case-hack=%s native: %v", opt, err)
		}
		cmd := exec.Command("nix-store", "--option", "use-case-hack", opt, "--dump", dir)
		cmd.Stdout = &want
		if err := cmd.Run(); err != nil {
			t.Fatalf("use-case-hack=%s nix-store: %v", opt, err)
		}
		if !bytes.Equal(got.Bytes(), want.Bytes()) {
			t.Fatalf("use-case-hack=%s NAR mismatch (got %d, want %d)", opt, got.Len(), want.Len())
		}
	}

	// Verify colliding unhacked names fail when use-case-hack is enabled.
	collide := filepath.Join(root, "collide")
	if err := os.MkdirAll(collide, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(collide, "foo"), []byte("a"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(collide, "foo~nix~case~hack~1"),
		[]byte("b"),
		0o644,
	); err != nil {
		t.Fatal(err)
	}
	cinfo, err := os.Lstat(collide)
	if err != nil {
		t.Fatal(err)
	}
	tr := true
	if err := dumpPathNativeWithOptions(
		context.Background(),
		io.Discard,
		collide,
		cinfo,
		&tr,
	); err == nil {
		t.Fatal("expected collision error when two entries unhack to the same name")
	}
}

func TestDumpPathNativeDepthLimit(t *testing.T) {
	root := t.TempDir()
	d := root
	for range maxNarDepth - 1 {
		d = filepath.Join(d, "a")
	}
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(root)
	if err != nil {
		t.Fatal(err)
	}
	if err := dumpPathNative(context.Background(), io.Discard, root, info); err != nil {
		t.Fatalf("depth %d should succeed: %v", maxNarDepth-1, err)
	}
	if err := os.MkdirAll(filepath.Join(d, "a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := dumpPathNative(context.Background(), io.Discard, root, info); err == nil {
		t.Fatalf("depth %d should exceed Nix NAR depth limit", maxNarDepth)
	}
}

func TestDumpPathNativeUnreadableEmptyRoot(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses 0o000 permissions")
	}
	p := filepath.Join(t.TempDir(), "unreadable")
	if err := os.WriteFile(p, nil, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(p, 0o600) })
	info, err := os.Lstat(p)
	if err != nil {
		t.Fatal(err)
	}
	if err := dumpPathNative(context.Background(), io.Discard, p, info); err == nil {
		t.Fatal("expected permission error for unreadable empty root file")
	}
}

func BenchmarkDumpPathNative(b *testing.B) {
	dir := b.TempDir()
	for i := range 20 {
		p := filepath.Join(dir, string(rune('a'+i))+".bin")
		if err := os.WriteFile(p, bytes.Repeat([]byte{byte(i)}, 4096), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	for b.Loop() {
		if err := DumpPath(context.Background(), io.Discard, dir); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkDumpPathSubprocess(b *testing.B) {
	if _, err := exec.LookPath("nix-store"); err != nil {
		b.Skip("nix-store not available")
	}
	dir, err := filepath.EvalSymlinks(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	for i := range 20 {
		p := filepath.Join(dir, string(rune('a'+i))+".bin")
		if err := os.WriteFile(p, bytes.Repeat([]byte{byte(i)}, 4096), 0o644); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	for b.Loop() {
		if err := dumpPathSubprocess(context.Background(), io.Discard, dir); err != nil {
			b.Fatal(err)
		}
	}
}
