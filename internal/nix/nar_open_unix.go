//go:build unix

package nix

import (
	"os"
	"syscall"
)

// openRegularNoFollow opens path read-only without following a final symlink
// and without blocking if a FIFO was swapped in at path.
func openRegularNoFollow(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
