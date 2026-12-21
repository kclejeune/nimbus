//go:build !unix

package nix

import "os"

func openRegularNoFollow(path string) (*os.File, error) {
	return os.Open(path)
}
