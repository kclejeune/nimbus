package main

import (
	"context"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/spf13/cobra"

	"github.com/kclejeune/nimbus/internal/nix"
	"github.com/kclejeune/nimbus/internal/push"
)

// Store paths appear atomically via rename, but registration in the Nix
// database lags; debounce and let path-info decide validity.
const watchDebounce = 2 * time.Second

// If we exceed this interval with no new paths, start pushing to flush the queue
// to take advantage of idle time during slow rebuilds. Set to 0 to disable.
const defaultBatchIdle = 15 * time.Second

func watchStoreCmd() *cobra.Command {
	var jobs int

	cmd := &cobra.Command{
		Use:   "watch-store [SERVER:]CACHE",
		Short: "Watch the Nix store and push new paths as they appear",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			ref, client, err := resolveCache(args[0])
			if err != nil {
				return err
			}
			if err := requireToken(ref); err != nil {
				return err
			}
			pusher := newPusher(client, ref.Cache, jobs)
			// Unfinished builds and GC casualties are routine while watching;
			// skipping them must not fail the run.
			pusher.SkipInvalid = true
			fmt.Printf("👀 Watching %s; pushing new paths to %q\n", nix.StoreDir, ref.Cache)
			return watchAndPush(cmd.Context(), pusher, nil, false, 0, nil)
		},
	}

	cmd.Flags().IntVarP(&jobs, "jobs", "j", 5, "parallel upload jobs")
	return cmd
}

func watchExecCmd() *cobra.Command {
	var jobs int
	var batch bool
	var batchIdle time.Duration

	cmd := &cobra.Command{
		Use:   "watch-exec [SERVER:]CACHE COMMAND [ARGS...]",
		Short: "Run a command, pushing new store paths as they appear",
		Long: `Runs COMMAND while watching the Nix store, collecting new paths and pushing
them to the cache in one shot after it exits (even when COMMAND fails),
deduplicating the closure and the already-present check across the whole run.

In batch mode, an idle gap in new store paths (--batch-idle) is treated as a
build stall on a long derivation and flushes what has accumulated so far, so
uploads spread over build idle time instead of spiking after COMMAND exits; a
final flush still runs at exit. Set --batch-idle=0 to only push at exit.

With --batch=false, paths are instead pushed individually as they settle
while COMMAND is still running.`,
		Args: cobra.MinimumNArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			ref, client, err := resolveCache(args[0])
			if err != nil {
				return err
			}
			if err := requireToken(ref); err != nil {
				return err
			}
			pusher := newPusher(client, ref.Cache, jobs)
			// The child owns stdout while it runs. Streaming and idle-batch pushes
			// can overlap its output, so a cursor-moving renderer would overwrite
			// command output that Bubble Tea does not know about.
			pusher.NewProgress = nil
			// Unfinished builds and GC casualties are routine while watching;
			// skipping them must not fail the run.
			pusher.SkipInvalid = true
			if batch {
				fmt.Printf("👀 Watching %s; will push new paths to %q after the command exits\n",
					nix.StoreDir, ref.Cache)
			} else {
				fmt.Printf("👀 Watching %s; pushing new paths to %q\n", nix.StoreDir, ref.Cache)
			}

			stop := make(chan struct{})
			done := make(chan error, 1)
			ready := make(chan struct{})
			go func() { done <- watchAndPush(cmd.Context(), pusher, stop, batch, batchIdle, ready) }()

			// Paths created before the watcher is in place are invisible to
			// it, so don't start the command until then.
			select {
			case <-ready:
			case err := <-done:
				return err
			}

			beforeMtime, beforeAt, beforeOK := storeDirModTime()

			child := exec.CommandContext(cmd.Context(), args[1], args[2:]...)
			child.Stdin = os.Stdin
			child.Stdout = os.Stdout
			child.Stderr = os.Stderr
			runErr := child.Run()

			// Give fsnotify / Nix registration at most one debounce window
			// since the store directory last changed; skip the sleep completely
			// when /nix/store did not change or already settled before exit.
			if wait := watchExitDebounce(beforeMtime, beforeAt, beforeOK); wait > 0 {
				time.Sleep(wait)
			}
			close(stop)
			if err := <-done; err != nil {
				if runErr == nil {
					return err
				}
				// The command's failure wins the exit code, but a failed
				// flush must not vanish with it.
				fmt.Fprintf(os.Stderr, "push: %v\n", err)
			}
			return runErr
		},
	}

	cmd.Flags().IntVarP(&jobs, "jobs", "j", 5, "parallel upload jobs")
	cmd.Flags().
		BoolVar(&batch, "batch", true, "push everything in one shot after the command exits (--batch=false streams pushes)")
	cmd.Flags().DurationVar(&batchIdle, "batch-idle", defaultBatchIdle,
		"in batch mode, flush accumulated paths after this idle gap in new store paths (0 waits until exit)")
	// Stop flag parsing at the first positional so COMMAND's own flags (e.g.
	// `sh -c`) aren't claimed by watch-exec.
	cmd.Flags().SetInterspersed(false)
	return cmd
}

// watchAndPush pushes new store paths as they settle until stop closes (any
// still-pending paths are flushed) or ctx is cancelled. With batch, settled
// paths accumulate and the stop flush pushes them as a single batch; if
// batchIdle > 0, an idle gap that long with no new paths also flushes what has
// settled so far (a mid-run batch). ready (if non-nil) is closed once new store
// paths are guaranteed visible.
func watchAndPush(
	ctx context.Context,
	pusher *push.Pusher,
	stop <-chan struct{},
	batch bool,
	batchIdle time.Duration,
	ready chan<- struct{},
) error {
	// fsnotify's kqueue backend watches a directory by holding an fd for every
	// entry in it, adding one per new store path (.drv files included) and
	// never releasing them. A store that grows past the process fd limit makes
	// every later rescan fail on open — and fsnotify discards that error at the
	// dirChange call site, so the watch goes deaf mid-run with no diagnostic
	// and the paths a build just produced are never pushed. Polling has no
	// per-entry cost, so use it on macOS unconditionally.
	if runtime.GOOS == "darwin" {
		return pollAndPush(ctx, pusher, stop, batch, batchIdle, ready)
	}

	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		return err
	}
	defer func() { _ = watcher.Close() }()
	if err := watcher.Add(nix.StoreDir); err != nil {
		// kqueue (the other BSDs) watches a directory by opening every entry in
		// it and fails on unopenable ones (e.g. sockets in the store); fall back
		// to diffing directory listings.
		fmt.Fprintf(os.Stderr, "watch %s: %v; falling back to polling\n", nix.StoreDir, err)
		return pollAndPush(ctx, pusher, stop, batch, batchIdle, ready)
	}
	if ready != nil {
		close(ready)
	}

	pending := map[string]time.Time{}
	lastActivity := time.Now()
	record := func(event fsnotify.Event) {
		if !event.Has(fsnotify.Create) {
			return
		}
		path := event.Name
		if filepath.Dir(path) != nix.StoreDir || ignoredStoreName(filepath.Base(path)) {
			return
		}
		pending[path] = time.Now()
		lastActivity = time.Now()
	}

	ticker := time.NewTicker(watchDebounce)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-stop:
			// Drain any queued events, then flush everything pending.
			for {
				select {
				case event := <-watcher.Events:
					record(event)
					continue
				default:
				}
				break
			}
			return flushPending(ctx, pusher, pending, batch)
		case event, ok := <-watcher.Events:
			if !ok {
				return nil
			}
			record(event)
		case err, ok := <-watcher.Errors:
			if !ok {
				return nil
			}
			fmt.Fprintf(os.Stderr, "watch error: %v\n", err)
		case <-ticker.C:
			if batch {
				if batchIdle > 0 && len(pending) > 0 && time.Since(lastActivity) >= batchIdle {
					pushSettled(ctx, pusher, pending)
				}
				continue
			}
			pushSettled(ctx, pusher, pending)
		}
	}
}

// pollAndPush is the fallback watcher for stores fsnotify cannot handle:
// it diffs directory listings on the debounce tick. New entries are complete
// when first seen (store paths appear via rename), so the same debounce
// covers the registration lag.
func pollAndPush(
	ctx context.Context,
	pusher *push.Pusher,
	stop <-chan struct{},
	batch bool,
	batchIdle time.Duration,
	ready chan<- struct{},
) error {
	// Snapshot mtime and wall time before reading the directory so any entry
	// created during Readdirnames — or in the same coarse FS timestamp tick —
	// is guaranteed to be seen by at least one scan after the mtime stabilizes.
	lastMtime, lastScanAt, hasMtime := storeDirModTime()
	names, err := storeNames()
	if err != nil {
		return err
	}
	known := make(map[string]struct{}, len(names))
	for _, name := range names {
		known[name] = struct{}{}
	}
	if ready != nil {
		close(ready)
	}

	pending := map[string]time.Time{}
	lastActivity := time.Now()
	scan := func(force bool) {
		mtime, now, ok := storeDirModTime()
		if !force && ok && hasMtime && mtime.Equal(lastMtime) &&
			lastScanAt.Sub(mtime) >= watchDebounce {
			return
		}
		names, err := storeNames()
		if err != nil {
			// Clear cached mtime so a transient read failure never suppresses
			// subsequent polling ticks.
			hasMtime = false
			fmt.Fprintf(os.Stderr, "watch error: %v\n", err)
			return
		}
		if ok {
			lastMtime, lastScanAt, hasMtime = mtime, now, true
		} else {
			hasMtime = false
		}
		seenAt := time.Now()
		for _, name := range names {
			if _, seen := known[name]; seen {
				continue
			}
			known[name] = struct{}{}
			if !ignoredStoreName(name) {
				pending[filepath.Join(nix.StoreDir, name)] = seenAt
				lastActivity = seenAt
			}
		}
	}

	ticker := time.NewTicker(watchDebounce)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-stop:
			scan(true)
			return flushPending(ctx, pusher, pending, batch)
		case <-ticker.C:
			scan(false)
			if batch {
				if batchIdle > 0 && len(pending) > 0 && time.Since(lastActivity) >= batchIdle {
					pushSettled(ctx, pusher, pending)
				}
				continue
			}
			pushSettled(ctx, pusher, pending)
		}
	}
}

func storeDirModTime() (mtime, checkedAt time.Time, ok bool) {
	checkedAt = time.Now()
	st, err := os.Stat(nix.StoreDir)
	if err != nil {
		return time.Time{}, checkedAt, false
	}
	return st.ModTime(), checkedAt, true
}

// watchExitDebounce returns how long watch-exec should wait after the child
// exits for final store writes and DB registration to settle. It skips the
// sleep only when /nix/store was already quiet before the command started and
// its mtime did not change during execution; otherwise it waits the full
// debounce window so coarse FS timestamps and fsnotify delivery cannot race.
func watchExitDebounce(beforeMtime, beforeAt time.Time, beforeOK bool) time.Duration {
	afterMtime, _, afterOK := storeDirModTime()
	if beforeOK && afterOK && afterMtime.Equal(beforeMtime) &&
		beforeAt.Sub(afterMtime) >= watchDebounce {
		return 0
	}
	return watchDebounce
}

// storeNames lists the store directory, skipping the sort and stat work of
// os.ReadDir — the store can hold hundreds of thousands of entries and this
// runs every tick.
func storeNames() ([]string, error) {
	dir, err := os.Open(nix.StoreDir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = dir.Close() }()
	return dir.Readdirnames(-1)
}

// pushSettled pushes all paths past the debounce window as one batch (Push
// dedupes the closure union and skips paths that never registered), printing
// failures without stopping the watch.
func pushSettled(ctx context.Context, pusher *push.Pusher, pending map[string]time.Time) {
	var due []string
	for path, seen := range pending {
		if time.Since(seen) < watchDebounce {
			continue
		}
		delete(pending, path)
		due = append(due, path)
	}
	if len(due) == 0 {
		return
	}
	slices.Sort(due)
	if err := pusher.Push(ctx, due); err != nil {
		fmt.Fprintf(os.Stderr, "push: %v\n", err)
		// Re-queue with fresh timestamps so a transient outage retries after
		// the next debounce window instead of dropping the paths for the
		// watcher's lifetime. Already-pushed paths cost one get-missing-paths
		// dedup; a persistent failure re-reports once per settle cycle.
		now := time.Now()
		for _, path := range due {
			pending[path] = now
		}
	}
}

// flushPending pushes everything still pending in one shot. In batch mode the
// error is returned (it decides watch-exec's exit code); in streaming mode it
// is printed like any other push failure, keeping the flush non-fatal.
func flushPending(
	ctx context.Context,
	pusher *push.Pusher,
	pending map[string]time.Time,
	batch bool,
) error {
	if len(pending) == 0 {
		return nil
	}
	err := pusher.Push(ctx, slices.Sorted(maps.Keys(pending)))
	if err != nil && !batch {
		fmt.Fprintf(os.Stderr, "push: %v\n", err)
		return nil
	}
	return err
}

// nixBase32Table marks characters valid in Nix's 32-char base32 store hash
// prefix (0-9a-df-np-sv-z). Anything else in the store directory (tmp-* build
// dirs, .links, lock files) is not a store path and would make
// `nix-store --check-validity` fail the whole flush batch.
var nixBase32Table = func() (t [256]bool) {
	for i := range len("0123456789abcdfghijklmnpqrsvwxyz") {
		t["0123456789abcdfghijklmnpqrsvwxyz"[i]] = true
	}
	return t
}()

func hasStoreHashPrefix(name string) bool {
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

func ignoredStoreName(name string) bool {
	return !hasStoreHashPrefix(name) ||
		strings.HasSuffix(name, ".drv") ||
		// Nix creates Linux build sandboxes beside their derivations; these
		// directories are never registered as valid store paths.
		strings.HasSuffix(name, ".drv.chroot") ||
		strings.HasSuffix(name, ".lock") ||
		strings.Contains(name, ".tmp")
}
