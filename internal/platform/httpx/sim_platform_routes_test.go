package httpx

import (
	"net/http"
	"testing"
)

func TestSimPlatformWorldContextRoutePermissions(t *testing.T) {
	cases := []struct {
		method string
		parts  []string
		want   string
	}{
		{http.MethodGet, []string{"sim-platform", "assets", "catalog"}, "operational.read"},
		{http.MethodGet, []string{"sim-platform", "assets", "radar.glb"}, "operational.read"},
		{http.MethodPost, []string{"sim-platform", "assets", "catalog"}, ""},
		{http.MethodGet, []string{"sim-platform", "sim", "assets", "catalog"}, "operational.read"},
		{http.MethodGet, []string{"sim-platform", "sim", "assets", "cruise_missile.glb"}, "operational.read"},
		{http.MethodGet, []string{"sim-platform", "salvo", "assets", "tier1_sam.glb"}, "operational.read"},
		{http.MethodGet, []string{"sim-platform", "coverage", "assets", "radar.glb"}, "operational.read"},
		{http.MethodPost, []string{"sim-platform", "sim", "assets", "radar.glb"}, ""},
		{http.MethodPost, []string{"sim-platform", "world-context", "preview"}, "operational.read"},
		{http.MethodGet, []string{"sim-platform", "world-context", "snapshots"}, "operational.read"},
		{http.MethodPost, []string{"sim-platform", "world-context", "snapshots"}, "operational.read"},
		{http.MethodGet, []string{"sim-platform", "world-context", "snapshots", "snap_123"}, "operational.read"},
		{http.MethodGet, []string{"sim-platform", "sessions", "sess_1", "world-ledger"}, "operational.read"},
		{http.MethodDelete, []string{"sim-platform", "world-context", "snapshots", "snap_123"}, ""},
		{http.MethodGet, []string{"sim-platform", "world-context", "preview"}, ""},
	}
	for _, tc := range cases {
		if got := simPlatformPermission(tc.method, tc.parts); got != tc.want {
			t.Errorf("simPlatformPermission(%s, %v) = %q, want %q", tc.method, tc.parts, got, tc.want)
		}
	}
}
