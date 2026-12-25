package httpx

import "net/http"

func operationalPermission(method string, parts []string) string {
	if len(parts) < 2 || parts[0] != "operational" {
		return ""
	}
	switch parts[1] {
	case "summary", "runs":
		if method == http.MethodGet && len(parts) == 2 {
			return "sources.read"
		}
	case "alerts":
		if method == http.MethodGet && len(parts) == 2 {
			return "sources.read"
		}
		if method == http.MethodPost && len(parts) == 4 && (parts[3] == "acknowledge" || parts[3] == "resolve") {
			return "sources.read"
		}
	case "geofences":
		if method == http.MethodPost && len(parts) == 3 && parts[2] == "seed" {
			return "sources.read"
		}
	case "watchboxes":
		if len(parts) == 2 && (method == http.MethodGet || method == http.MethodPost) {
			return "sources.read"
		}
		if len(parts) == 4 && method == http.MethodPost && (parts[3] == "coverage" || parts[3] == "arm-swath" || parts[3] == "mode") {
			return "sources.read"
		}
	case "road-triage":
		if len(parts) == 3 && ((method == http.MethodPost && (parts[2] == "run" || parts[2] == "verdicts")) || (method == http.MethodGet && parts[2] == "latest")) {
			return "sources.read"
		}
	case "maritime-mda", "oil-slick", "desert-mobility":
		if len(parts) == 3 && ((method == http.MethodPost && parts[2] == "run") || (method == http.MethodGet && parts[2] == "latest")) {
			return "sources.read"
		}
	case "gnss-ew":
		if len(parts) == 3 && ((method == http.MethodPost && parts[2] == "run") || (method == http.MethodGet && parts[2] == "cells")) {
			return "sources.read"
		}
	case "tip-and-cue":
		if len(parts) == 3 && method == http.MethodPost && parts[2] == "run" {
			return "sources.read"
		}
	}
	return ""
}
