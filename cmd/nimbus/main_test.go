package main

import (
	"runtime/debug"
	"testing"
)

func TestClientAgent(t *testing.T) {
	for _, tc := range []struct{ version, commit, want string }{
		{"0.10.3", "1234567890abcdef", "nimbus/0.10.3 (commit 1234567890ab)"},
		{"0.10.3-dev+gabc1234", "abc1234", "nimbus/0.10.3-dev+gabc1234"},
		{"dev", "abc123", "nimbus/dev (commit abc123)"},
	} {
		if got := buildAgent(tc.version, tc.commit, nil); got != tc.want {
			t.Errorf("got %q, want %q", got, tc.want)
		}
	}
}

func TestLocalAgent(t *testing.T) {
	info := &debug.BuildInfo{
		Settings: []debug.BuildSetting{
			{Key: "vcs.modified", Value: "true"},
			{Key: "vcs.revision", Value: "abcdef1234567890"},
		},
	}
	if got := buildAgent("dev", "none", info); got != "nimbus/dev+dirty (commit abcdef123456)" {
		t.Fatal(got)
	}
	if got := buildAgent("1.2.3+gabc", "abc", info); got != "nimbus/1.2.3+gabc.dirty" {
		t.Fatal(got)
	}
	if got := buildAgent("dev", "", nil); got != "nimbus/dev" {
		t.Fatal(got)
	}
}
