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
