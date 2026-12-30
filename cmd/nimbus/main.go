// Package main is the CLI entry point for nimbus.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime/debug"
	"strings"

	"github.com/charmbracelet/fang"
	"github.com/spf13/cobra"

	"github.com/kclejeune/nimbus/internal/api"
	"github.com/kclejeune/nimbus/internal/config"
)

var (
	cfgFile string

	// Set via -ldflags at build time by goreleaser.
	version = "dev"
	commit  = "none"
)

func clientAgent(v, rev string) string {
	info, _ := debug.ReadBuildInfo()
	return buildAgent(v, rev, info)
}

func buildAgent(v, rev string, info *debug.BuildInfo) string {
	dirty := false
	if info != nil {
		for _, setting := range info.Settings {
			switch setting.Key {
			case "vcs.revision":
				if rev == "" || rev == "none" {
					rev = setting.Value
				}
			case "vcs.modified":
				dirty = setting.Value == "true"
			}
		}
	}
	if dirty {
		if strings.Contains(v, "+") {
			v += ".dirty"
		} else {
			v += "+dirty"
		}
	}
	return formatAgent(v, rev)
}

func formatAgent(v, rev string) string {
	agent := "nimbus/" + v
	if rev != "" && rev != "none" && !strings.Contains(v, "+g") {
		agent += " (commit " + rev[:min(12, len(rev))] + ")"
	}
	return agent
}

func main() {
	api.UserAgent = clientAgent(version, commit)
	root := &cobra.Command{
		Use:   "nimbus",
		Short: "Client for nimbus, a self-hostable Nix binary cache",
		Long: `nimbus pushes store paths to and configures caches on a nimbus server
(attic-compatible protocol on Cloudflare Workers).

Servers come from the config file (nimbus login), overlaid with environment
variables mirroring its shape: NIMBUS_DEFAULT_SERVER,
NIMBUS_SERVERS_<NAME>_ENDPOINT, NIMBUS_SERVERS_<NAME>_TOKEN, and
NIMBUS_SERVERS_<NAME>_TOKEN_FILE (a file holding the token, e.g. a secret
path). For CI, the shortcuts NIMBUS_ENDPOINT (server when none is named) and
NIMBUS_AUTH_TOKEN or NIMBUS_AUTH_TOKEN_FILE (token override) skip naming a
server entirely.`,
		SilenceUsage: true,
	}

	root.PersistentFlags().
		StringVarP(&cfgFile, "config", "c", "", "config file (default: ~/.config/nimbus/config.toml)")

	root.AddCommand(loginCmd())
	root.AddCommand(whoamiCmd())
	root.AddCommand(doctorCmd())
	root.AddCommand(tokenCmd())
	root.AddCommand(useCmd())
	root.AddCommand(pushCmd())
	root.AddCommand(cacheCmd())
	root.AddCommand(watchStoreCmd())
	root.AddCommand(watchExecCmd())
	root.AddCommand(gcCmd())
	root.AddCommand(repairCmd())
	root.AddCommand(purgeCmd())

	if err := fang.Execute(
		context.Background(),
		root,
		fang.WithVersion(version),
		fang.WithCommit(commit),
	); err != nil {
		os.Exit(exitCode(err))
	}
}

// exitCode classifies failures sysexits-style so CI can tell "retry the job"
// from "fix your credentials/config" without parsing error text.
func exitCode(err error) int {
	var apiErr *api.Error
	if errors.As(err, &apiErr) {
		switch {
		case apiErr.Transient():
			return 75 // EX_TEMPFAIL: transient server trouble
		case apiErr.AuthFailure():
			return 77 // EX_NOPERM: token missing, expired, or underprivileged
		}
	}
	if errors.Is(err, config.ErrConfig) {
		return 78 // EX_CONFIG: no or unknown server configured
	}
	return 1
}

func loadConfig() (*config.Config, error) {
	return config.Load(cfgFile)
}

// resolveCache parses [server:]cache against the config and returns an API
// client for its server.
func resolveCache(ref string) (*config.CacheRef, *api.Client, error) {
	cfg, err := loadConfig()
	if err != nil {
		return nil, nil, err
	}
	resolved, err := cfg.ResolveCache(ref)
	if err != nil {
		return nil, nil, err
	}
	return resolved, api.New(resolved.Server.Endpoint, resolved.Server.Token), nil
}

// requireToken guards commands that cannot work anonymously (pushes), so a
// missing token fails up front instead of as an opaque 401 mid-run — e.g. CI
// where the secret resolved to an empty NIMBUS_AUTH_TOKEN.
func requireToken(ref *config.CacheRef) error {
	if strings.TrimSpace(ref.Server.Token) == "" {
		return fmt.Errorf(
			"%w: no auth token for server %q (%s); run `nimbus login %s <endpoint>` or set %s",
			config.ErrConfig, ref.ServerName, ref.Server.Endpoint, ref.ServerName, config.TokenEnv,
		)
	}
	return nil
}
