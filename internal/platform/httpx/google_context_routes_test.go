package httpx

import (
	"net/http"
	"testing"
)

func TestGoogleContextPermissionRoutes(t *testing.T) {
	cases := []struct {
		method string
		parts  []string
		want   string
	}{
		{http.MethodGet, []string{"google-context", "status"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "status"}, ""},
		{http.MethodGet, []string{"google-context", "links"}, "operational.read"},
		{http.MethodDelete, []string{"google-context", "links", "glink_1"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "links"}, ""},
		{http.MethodPost, []string{"google-context", "resolve"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "search-places"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "routes"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "search-along-route"}, "operational.read"},
		{http.MethodGet, []string{"google-context", "composite-indices"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "composite-indices"}, "operational.read"},
		{http.MethodGet, []string{"google-context", "threads"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "threads"}, "operational.read"},
		{http.MethodGet, []string{"google-context", "threads", "gthread_1"}, "operational.read"},
		{http.MethodDelete, []string{"google-context", "threads", "gthread_1"}, "operational.read"},
		{http.MethodPost, []string{"google-context", "threads", "gthread_1", "messages"}, "operational.read"},
		{http.MethodGet, []string{"google-context", "threads", "gthread_1", "messages"}, ""},
		{http.MethodPost, []string{"google-context", "lookup-weather"}, ""},
	}
	for _, tc := range cases {
		got := googleContextPermission(tc.method, tc.parts)
		if got != tc.want {
			t.Errorf("googleContextPermission(%s, %v) = %q, want %q", tc.method, tc.parts, got, tc.want)
		}
	}
}
