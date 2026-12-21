// Package nix queries the local Nix store via the nix CLI and streams NARs.
package nix

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
)

const StoreDir = "/nix/store"

// Bound argv byte size and count for nix / nix-store invocations on large
// --stdin pushes. Staying within 128 KiB of argv bytes stays safe even under
// Linux's 256 KiB small-stack ARG_MAX while keeping batches large so recursive
// `nix path-info` does not repeatedly re-walk shared closures.
const (
	nixArgBatchSize = 2048
	nixArgMaxBytes  = 128 * 1024
)

// batchPathArgs splits paths into chunks bounded by both nixArgBatchSize and
// nixArgMaxBytes (counting each argument's length plus NUL terminator + pointer
// overhead) so execve never fails with E2BIG regardless of path lengths.
func batchPathArgs(paths []string) [][]string {
	var batches [][]string
	start := 0
	bytes := 0
	for i, p := range paths {
		argCost := len(p) + 16
		if i > start && (i-start >= nixArgBatchSize || bytes+argCost > nixArgMaxBytes) {
			batches = append(batches, paths[start:i])
			start = i
			bytes = 0
		}
		bytes += argCost
	}
	if start < len(paths) {
		batches = append(batches, paths[start:])
	}
	return batches
}

// PathInfo is the metadata needed to upload one store path.
type PathInfo struct {
	Path string
	// NarHash as "sha256:<64 hex chars>".
	NarHash string
	NarSize int64
	// References as store path base names.
	References []string
	// Deriver base name, or empty.
	Deriver string
	Sigs    []string
	CA      string
}

// BaseName strips the store dir: /nix/store/<hash>-name -> <hash>-name.
func BaseName(storePath string) string {
	return path.Base(storePath)
}

// HashPart returns the 32-character store path hash.
func HashPart(storePath string) string {
	base := BaseName(storePath)
	if len(base) < 32 {
		return base
	}
	return base[:32]
}

// SplitValid partitions paths into those valid in the local store and those
// not. Unlike `nix path-info`, `nix-store --check-validity --print-invalid`
// reports invalid paths on stdout without failing the whole query.
func SplitValid(ctx context.Context, paths []string) (valid, invalid []string, err error) {
	if len(paths) == 0 {
		return nil, nil, nil
	}
	invalidSet := make(map[string]bool)
	for _, batch := range batchPathArgs(paths) {
		args := append([]string{"--check-validity", "--print-invalid"}, batch...)
		cmd := exec.CommandContext(ctx, "nix-store", args...)
		out, err := cmd.Output()
		if err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				return nil, nil, fmt.Errorf(
					"nix-store --check-validity: %s",
					strings.TrimSpace(string(ee.Stderr)),
				)
			}
			return nil, nil, fmt.Errorf("nix-store --check-validity: %w", err)
		}
		for line := range strings.SplitSeq(string(out), "\n") {
			if line = strings.TrimSpace(line); line != "" {
				invalidSet[line] = true
			}
		}
	}
	for _, p := range paths {
		if invalidSet[p] {
			invalid = append(invalid, p)
		} else {
			valid = append(valid, p)
		}
	}
	return valid, invalid, nil
}

// ResolveValidPathInfos returns path metadata (optionally recursive) for every
// valid path in paths, plus the slice of invalid paths. On the common all-valid
// path it completes in a single `nix path-info` invocation instead of running
// `nix-store --check-validity` up front, falling back to SplitValid only when
// an input path is missing on disk or rejected by `nix path-info`.
func ResolveValidPathInfos(
	ctx context.Context,
	paths []string,
	recursive bool,
) (infos []PathInfo, invalid []string, err error) {
	if len(paths) == 0 {
		return nil, nil, nil
	}

	// Quick local-existence precheck: only take the optimistic `nix path-info`
	// fast path when every operand is a clean /nix/store/... path present on
	// disk. Relative/flake paths (e.g. "./dir") must go through SplitValid so
	// `nix path-info` cannot interpret them as flake installables.
	allPresentStorePaths := true
	const storePrefix = StoreDir + "/"
	for _, p := range paths {
		if !strings.HasPrefix(p, storePrefix) ||
			filepath.Clean(p) != p ||
			strings.Contains(p, "#") {
			allPresentStorePaths = false
			break
		}
		if _, statErr := os.Lstat(p); statErr != nil {
			allPresentStorePaths = false
			break
		}
	}

	var firstErr error
	if allPresentStorePaths {
		infos, firstErr = queryPathInfo(ctx, paths, recursive)
		if firstErr == nil {
			return infos, nil, nil
		}
		if ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
	}

	valid, invalid, err := SplitValid(ctx, paths)
	if err != nil {
		return nil, nil, err
	}
	if len(valid) == 0 {
		return nil, invalid, nil
	}
	if len(invalid) == 0 && firstErr != nil {
		// All paths are valid, so the earlier queryPathInfo failure was not
		// caused by invalid inputs; surface it directly.
		return nil, nil, firstErr
	}
	infos, err = queryPathInfo(ctx, valid, recursive)
	if err != nil {
		return nil, invalid, err
	}
	return infos, invalid, nil
}

// rawPathInfo tolerates both `nix path-info --json` output shapes: an array
// of objects with a "path" field (older) or an object keyed by path (newer).
type rawPathInfo struct {
	Path       string   `json:"path"`
	NarHash    string   `json:"narHash"`
	NarSize    int64    `json:"narSize"`
	References []string `json:"references"`
	Deriver    *string  `json:"deriver"`
	Signatures []string `json:"signatures"`
	CA         *string  `json:"ca"`
	Valid      *bool    `json:"valid"`
}

func queryPathInfo(ctx context.Context, paths []string, recursive bool) ([]PathInfo, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	batches := batchPathArgs(paths)
	if len(batches) == 1 {
		return queryPathInfoBatch(ctx, batches[0], recursive)
	}
	seen := make(map[string]struct{}, len(paths))
	var merged []PathInfo
	for _, batch := range batches {
		infos, err := queryPathInfoBatch(ctx, batch, recursive)
		if err != nil {
			return nil, err
		}
		for _, info := range infos {
			if _, ok := seen[info.Path]; ok {
				continue
			}
			seen[info.Path] = struct{}{}
			merged = append(merged, info)
		}
	}
	return merged, nil
}

func queryPathInfoBatch(ctx context.Context, paths []string, recursive bool) ([]PathInfo, error) {
	args := []string{"path-info", "--json"}
	if recursive {
		args = append(args, "--recursive")
	}
	args = append(args, paths...)

	cmd := exec.CommandContext(ctx, "nix", args...)
	out, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return nil, fmt.Errorf("nix path-info: %s", strings.TrimSpace(string(ee.Stderr)))
		}
		return nil, fmt.Errorf("nix path-info: %w", err)
	}

	raws, err := parseRawPathInfos(out)
	if err != nil {
		return nil, err
	}

	infos := make([]PathInfo, 0, len(raws))
	for _, raw := range raws {
		if raw.Valid != nil && !*raw.Valid {
			return nil, fmt.Errorf("path is not valid in the local store: %s", raw.Path)
		}
		narHash, err := normalizeNarHash(raw.NarHash)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", raw.Path, err)
		}
		info := PathInfo{
			Path:    raw.Path,
			NarHash: narHash,
			NarSize: raw.NarSize,
			Sigs:    raw.Signatures,
		}
		for _, ref := range raw.References {
			info.References = append(info.References, BaseName(ref))
		}
		if raw.Deriver != nil && *raw.Deriver != "" && *raw.Deriver != "unknown-deriver" {
			info.Deriver = BaseName(*raw.Deriver)
		}
		if raw.CA != nil {
			info.CA = *raw.CA
		}
		infos = append(infos, info)
	}
	return infos, nil
}

// parseRawPathInfos peeks at the leading JSON token so modern Nix's map output
// does not waste a failed array unmarshal on every call.
func parseRawPathInfos(out []byte) ([]rawPathInfo, error) {
	trimmed := bytes.TrimLeft(out, " \t\r\n")
	if len(trimmed) > 0 && trimmed[0] == '[' {
		var asArray []rawPathInfo
		if err := json.Unmarshal(trimmed, &asArray); err != nil {
			return nil, fmt.Errorf("parsing nix path-info output: %w", err)
		}
		return asArray, nil
	}
	var asMap map[string]*rawPathInfo
	if err := json.Unmarshal(trimmed, &asMap); err != nil {
		return nil, fmt.Errorf("parsing nix path-info output: %w", err)
	}
	raws := make([]rawPathInfo, 0, len(asMap))
	for p, raw := range asMap {
		if raw == nil {
			f := false
			raws = append(raws, rawPathInfo{Path: p, Valid: &f})
			continue
		}
		info := *raw
		info.Path = p
		raws = append(raws, info)
	}
	return raws, nil
}

// DumpPath streams the NAR serialization of a store path to w. When the path
// is locally readable it serializes in-process without spawning `nix-store
// --dump`, falling back to the subprocess when the path is not directly
// accessible on the local filesystem (e.g. remote stores or mocked tests).
func DumpPath(ctx context.Context, w io.Writer, storePath string) error {
	info, err := os.Lstat(storePath)
	if err != nil {
		return dumpPathSubprocess(ctx, w, storePath)
	}
	return dumpPathNative(ctx, w, storePath, info)
}

func dumpPathSubprocess(ctx context.Context, w io.Writer, storePath string) error {
	cmd := exec.CommandContext(ctx, "nix-store", "--dump", storePath)
	cmd.Stdout = w
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return fmt.Errorf("nix-store --dump %s: %s", storePath, msg)
		}
		return fmt.Errorf("nix-store --dump %s: %w", storePath, err)
	}
	return nil
}

// normalizeNarHash converts SRI ("sha256-<base64>"), base32
// ("sha256:<52 chars>"), or hex ("sha256:<64 hex>") to "sha256:<64 hex>".
func normalizeNarHash(hash string) (string, error) {
	if rest, ok := strings.CutPrefix(hash, "sha256-"); ok {
		raw, err := base64.StdEncoding.DecodeString(rest)
		if err != nil || len(raw) != 32 {
			return "", fmt.Errorf("invalid SRI nar hash %q", hash)
		}
		return "sha256:" + hex.EncodeToString(raw), nil
	}
	if rest, ok := strings.CutPrefix(hash, "sha256:"); ok {
		switch len(rest) {
		case 64:
			return hash, nil
		case 52:
			raw, err := decodeNixBase32(rest)
			if err != nil {
				return "", fmt.Errorf("invalid base32 nar hash %q: %w", hash, err)
			}
			return "sha256:" + hex.EncodeToString(raw), nil
		}
	}
	return "", fmt.Errorf("unsupported nar hash format %q", hash)
}

const nixBase32Alphabet = "0123456789abcdfghijklmnpqrsvwxyz"

// nixBase32Table marks the bytes of nixBase32Alphabet for HasHashPrefix.
var nixBase32Table = func() (t [256]bool) {
	for i := range len(nixBase32Alphabet) {
		t[nixBase32Alphabet[i]] = true
	}
	return t
}()

// HasHashPrefix reports whether a store directory entry name starts with a
// 32-character Nix base32 hash and a dash, as every store path's does.
func HasHashPrefix(name string) bool {
	if len(name) < 33 || name[32] != '-' {
		return false
	}
	for i := range 32 {
		if !nixBase32Table[name[i]] {
			return false
		}
	}
	return true
}

// decodeNixBase32 reverses Nix's base32: digits are emitted most-significant
// first over the little-endian byte string.
func decodeNixBase32(s string) ([]byte, error) {
	out := make([]byte, len(s)*5/8)
	for n := 0; n < len(s); n++ {
		c := s[len(s)-1-n]
		digit := strings.IndexByte(nixBase32Alphabet, c)
		if digit < 0 {
			return nil, fmt.Errorf("invalid character %q", c)
		}
		b := n * 5
		i := b / 8
		j := b % 8
		out[i] |= byte(digit << j)
		if rem := digit >> (8 - j); rem != 0 {
			if i+1 >= len(out) {
				return nil, fmt.Errorf("invalid trailing bits")
			}
			out[i+1] |= byte(rem)
		}
	}
	return out, nil
}
