package httpx

import (
	"net/http"
	"testing"
)

func TestOperationalPermissionRoutes(t *testing.T) {
	cases := []struct {
		method string
		parts  []string
		want   string
	}{
		{http.MethodGet, []string{"operational", "summary"}, "sources.read"},
		{http.MethodGet, []string{"operational", "runs"}, "sources.read"},
		{http.MethodPost, []string{"operational", "summary"}, ""},
		{http.MethodPost, []string{"operational", "geofences", "seed"}, "sources.read"},
		{http.MethodGet, []string{"operational", "alerts"}, "sources.read"},
		{http.MethodPost, []string{"operational", "alerts", "alt_1", "acknowledge"}, "sources.read"},
		{http.MethodPost, []string{"operational", "alerts", "alt_1", "resolve"}, "sources.read"},
		{http.MethodGet, []string{"operational", "watchboxes"}, "sources.read"},
		{http.MethodPost, []string{"operational", "watchboxes"}, "sources.read"},
		{http.MethodPost, []string{"operational", "watchboxes", "wb_1", "arm-swath"}, "sources.read"},
		{http.MethodPost, []string{"operational", "watchboxes", "wb_1", "coverage"}, "sources.read"},
		{http.MethodPost, []string{"operational", "watchboxes", "wb_1", "mode"}, "sources.read"},
		{http.MethodPost, []string{"operational", "road-triage", "run"}, "sources.read"},
		{http.MethodPost, []string{"operational", "road-triage", "verdicts"}, "sources.read"},
		{http.MethodGet, []string{"operational", "road-triage", "latest"}, "sources.read"},
		{http.MethodPost, []string{"operational", "maritime-mda", "run"}, "sources.read"},
		{http.MethodPost, []string{"operational", "oil-slick", "run"}, "sources.read"},
		{http.MethodPost, []string{"operational", "desert-mobility", "run"}, "sources.read"},
		{http.MethodPost, []string{"operational", "gnss-ew", "run"}, "sources.read"},
		{http.MethodGet, []string{"operational", "gnss-ew", "cells"}, "sources.read"},
		{http.MethodPost, []string{"operational", "tip-and-cue", "run"}, "sources.read"},
		{http.MethodDelete, []string{"operational", "watchboxes"}, ""},
	}
	for _, tc := range cases {
		if got := operationalPermission(tc.method, tc.parts); got != tc.want {
			t.Errorf("operationalPermission(%s, %v) = %q, want %q", tc.method, tc.parts, got, tc.want)
		}
	}
}
