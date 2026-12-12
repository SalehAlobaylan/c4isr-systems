package httpx

import "net/http"

func googleContextPermission(method string, parts []string) string {
	if len(parts) < 2 || parts[0] != "google-context" {
		return ""
	}
	switch parts[1] {
	case "status":
		if method == http.MethodGet && len(parts) == 2 {
			return "operational.read"
		}
	case "links":
		if method == http.MethodGet && len(parts) == 2 {
			return "operational.read"
		}
		if method == http.MethodDelete && len(parts) == 3 {
			return "operational.read"
		}
	case "resolve", "search-places", "routes", "search-along-route":
		if method == http.MethodPost && len(parts) == 2 {
			return "operational.read"
		}
	case "composite-indices":
		if (method == http.MethodGet || method == http.MethodPost) && len(parts) == 2 {
			return "operational.read"
		}
	case "threads":
		if (method == http.MethodGet || method == http.MethodPost) && len(parts) == 2 {
			return "operational.read"
		}
		if (method == http.MethodGet || method == http.MethodDelete) && len(parts) == 3 {
			return "operational.read"
		}
		if method == http.MethodPost && len(parts) == 4 && parts[3] == "messages" {
			return "operational.read"
		}
	}
	return ""
}
