package googlecontext

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/config"
)

// Client abstracts upstream Google Maps Experience Agent Tools & Places Aggregate calls.
type Client interface {
	ResolveNames(ctx context.Context, names []string) ([]ResolvedPlaceID, error)
	ResolveMapsURLs(ctx context.Context, urls []string) ([]ResolvedPlaceID, error)
	SearchPlaces(ctx context.Context, req SearchPlacesRequest) (SearchPlacesResponse, error)
	ComputeRoutes(ctx context.Context, req ComputeRoutesRequest) (ComputeRoutesResponse, error)
	SearchAlongRoute(ctx context.Context, req SearchAlongRouteRequest) (SearchPlacesResponse, error)
	ComputeInsights(ctx context.Context, req AreaInsightsRequest) (AreaInsightsResponse, error)
	LookupWeather(ctx context.Context, lat, lng float64) error
}

// ClassifySearchPlacesSKU returns the exact Google Maps Platform billing SKU for search_places.
func ClassifySearchPlacesSKU(req SearchPlacesRequest) SKU {
	if req.IncludeExtendedDetails || req.PageSize > 5 {
		return SKUPro
	}
	return SKUEssentials
}

// ClassifyComputeRoutesSKU returns the exact Google Maps Platform billing SKU for compute_routes.
func ClassifyComputeRoutesSKU(req ComputeRoutesRequest) SKU {
	if req.TrafficAware || len(req.IntermediateWaypoints) > 10 {
		return SKUPro
	}
	return SKUEssentials
}

// HTTPClient is the hardened production client pinned strictly to configured Google endpoints.
type HTTPClient struct {
	cfg        config.GoogleContextConfig
	httpClient *http.Client
}

// NewHTTPClient creates a Google Maps Platform REST client with explicit timeouts
// and strict redirect refusal so X-Goog-Api-Key can never leak across redirects.
func NewHTTPClient(cfg config.GoogleContextConfig) *HTTPClient {
	return &HTTPClient{
		cfg: cfg,
		httpClient: &http.Client{
			Timeout: 20 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

func validateGoogleMapsInputURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
		return apperr.Validation("resolve_maps_urls requires valid HTTPS Google Maps URLs")
	}
	host := strings.ToLower(u.Hostname())
	allowed := host == "maps.app.goo.gl" ||
		host == "goo.gl" ||
		host == "google.com" ||
		host == "www.google.com" ||
		host == "maps.google.com" ||
		strings.HasSuffix(host, ".google.com")
	if !allowed {
		return apperr.Validation("resolve_maps_urls accepts only Google Maps HTTPS origins")
	}
	return nil
}

func sanitizeHTTPSURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
		return ""
	}
	return u.String()
}

func (c *HTTPClient) postJSON(ctx context.Context, baseURL, path string, payload any, out any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal google request: %w", err)
	}
	endpoint := strings.TrimRight(baseURL, "/") + path
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build google request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Goog-Api-Key", c.cfg.APIKey)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("google upstream request failed: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return fmt.Errorf("read google upstream response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(raw))
		if c.cfg.APIKey != "" {
			msg = strings.ReplaceAll(msg, c.cfg.APIKey, "[REDACTED]")
		}
		return fmt.Errorf("google upstream %s returned status %d: %s", path, resp.StatusCode, msg)
	}
	if out != nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, out); err != nil {
			return fmt.Errorf("decode google upstream response: %w", err)
		}
	}
	return nil
}

func (c *HTTPClient) ResolveNames(ctx context.Context, names []string) ([]ResolvedPlaceID, error) {
	if len(names) == 0 || len(names) > 20 {
		return nil, apperr.Validation("resolve_names accepts between 1 and 20 names per call")
	}
	var raw struct {
		PlaceIDs    []string `json:"placeIds"`
		MapsListURL string   `json:"mapsListUrl"`
		Places      []struct {
			Name    string `json:"name"`
			PlaceID string `json:"placeId"`
		} `json:"places"`
	}
	if err := c.postJSON(ctx, c.cfg.MapsToolsBaseURL, "/v1:resolveNames", map[string]any{"names": names}, &raw); err != nil {
		return nil, err
	}
	out := make([]ResolvedPlaceID, 0, len(names))
	if len(raw.Places) > 0 {
		for i, p := range raw.Places {
			input := p.Name
			if input == "" && i < len(names) {
				input = names[i]
			}
			if p.PlaceID != "" {
				out = append(out, ResolvedPlaceID{Input: input, PlaceID: p.PlaceID, MapsListURL: raw.MapsListURL, ResolvedVia: "resolve_names"})
			}
		}
		return out, nil
	}
	for i, pid := range raw.PlaceIDs {
		input := ""
		if i < len(names) {
			input = names[i]
		}
		if pid != "" {
			out = append(out, ResolvedPlaceID{Input: input, PlaceID: pid, MapsListURL: raw.MapsListURL, ResolvedVia: "resolve_names"})
		}
	}
	return out, nil
}

func (c *HTTPClient) ResolveMapsURLs(ctx context.Context, urls []string) ([]ResolvedPlaceID, error) {
	if len(urls) == 0 || len(urls) > 20 {
		return nil, apperr.Validation("resolve_maps_urls accepts between 1 and 20 URLs per call")
	}
	for _, rawURL := range urls {
		if err := validateGoogleMapsInputURL(rawURL); err != nil {
			return nil, err
		}
	}
	var raw struct {
		PlaceIDs    []string `json:"placeIds"`
		MapsListURL string   `json:"mapsListUrl"`
		Places      []struct {
			URL     string `json:"url"`
			PlaceID string `json:"placeId"`
		} `json:"places"`
	}
	if err := c.postJSON(ctx, c.cfg.MapsToolsBaseURL, "/v1:resolveMapsUrls", map[string]any{"urls": urls}, &raw); err != nil {
		return nil, err
	}
	out := make([]ResolvedPlaceID, 0, len(urls))
	if len(raw.Places) > 0 {
		for i, p := range raw.Places {
			input := p.URL
			if input == "" && i < len(urls) {
				input = urls[i]
			}
			if p.PlaceID != "" {
				out = append(out, ResolvedPlaceID{Input: input, PlaceID: p.PlaceID, MapsListURL: raw.MapsListURL, ResolvedVia: "resolve_maps_urls"})
			}
		}
		return out, nil
	}
	for i, pid := range raw.PlaceIDs {
		input := ""
		if i < len(urls) {
			input = urls[i]
		}
		if pid != "" {
			out = append(out, ResolvedPlaceID{Input: input, PlaceID: pid, MapsListURL: raw.MapsListURL, ResolvedVia: "resolve_maps_urls"})
		}
	}
	return out, nil
}

func (c *HTTPClient) SearchPlaces(ctx context.Context, req SearchPlacesRequest) (SearchPlacesResponse, error) {
	if strings.TrimSpace(req.TextQuery) == "" {
		return SearchPlacesResponse{}, apperr.Validation("textQuery is required")
	}
	pageSize := req.PageSize
	if pageSize <= 0 {
		pageSize = 5
	}
	if pageSize > 10 {
		pageSize = 10
	}
	req.PageSize = pageSize
	sku := ClassifySearchPlacesSKU(req)

	payload := map[string]any{
		"textQuery":              req.TextQuery,
		"pageSize":               pageSize,
		"includeExtendedDetails": req.IncludeExtendedDetails,
	}
	if req.LanguageCode != "" {
		payload["languageCode"] = req.LanguageCode
	}
	if req.RegionCode != "" {
		payload["regionCode"] = req.RegionCode
	}
	if req.LocationBias != nil {
		radius := req.RadiusMeters
		if radius <= 0 {
			radius = 3000
		}
		payload["locationBias"] = map[string]any{
			"circle": map[string]any{
				"center": map[string]any{
					"latitude":  req.LocationBias.Latitude,
					"longitude": req.LocationBias.Longitude,
				},
				"radius": radius,
			},
		}
	}

	var raw struct {
		Summary      string `json:"summary"`
		ContentToken string `json:"contentToken"`
		Places       []struct {
			PlaceID         string `json:"placeId"`
			ID              string `json:"id"`
			DisplayName     string `json:"displayName"`
			Name            string `json:"name"`
			GoogleMapsLinks struct {
				PlaceURI   string `json:"placeUri"`
				PlaceURL   string `json:"placeUrl"`
				ReviewsURI string `json:"reviewsUri"`
				ReviewsURL string `json:"reviewsUrl"`
			} `json:"googleMapsLinks"`
		} `json:"places"`
	}
	if err := c.postJSON(ctx, c.cfg.MapsToolsBaseURL, "/v1:searchText", payload, &raw); err != nil {
		return SearchPlacesResponse{}, err
	}

	places := make([]GroundedPlace, 0, len(raw.Places))
	links := make([]SourceLink, 0, len(raw.Places))
	for _, p := range raw.Places {
		pid := p.PlaceID
		if pid == "" {
			pid = p.ID
		}
		title := p.DisplayName
		if title == "" {
			title = p.Name
		}
		placeURL := sanitizeHTTPSURL(p.GoogleMapsLinks.PlaceURL)
		if placeURL == "" {
			placeURL = sanitizeHTTPSURL(p.GoogleMapsLinks.PlaceURI)
		}
		if placeURL == "" && pid != "" {
			placeURL = "https://www.google.com/maps/place/?q=place_id:" + url.QueryEscape(pid)
		}
		reviewsURL := sanitizeHTTPSURL(p.GoogleMapsLinks.ReviewsURL)
		if reviewsURL == "" {
			reviewsURL = sanitizeHTTPSURL(p.GoogleMapsLinks.ReviewsURI)
		}
		places = append(places, GroundedPlace{
			PlaceID:    pid,
			Name:       title,
			PlaceURL:   placeURL,
			ReviewsURL: reviewsURL,
		})
		if placeURL != "" {
			links = append(links, SourceLink{
				Title:      title,
				PlaceID:    pid,
				PlaceURL:   placeURL,
				ReviewsURL: reviewsURL,
			})
		}
	}

	return SearchPlacesResponse{
		SKU:          sku,
		Summary:      raw.Summary,
		Places:       places,
		SourceLinks:  links,
		ContentToken: raw.ContentToken,
		TokenTTLSec:  600,
		Attribution:  "Google Maps",
	}, nil
}

func (c *HTTPClient) ComputeRoutes(ctx context.Context, req ComputeRoutesRequest) (ComputeRoutesResponse, error) {
	if strings.TrimSpace(req.Origin) == "" || strings.TrimSpace(req.Destination) == "" {
		return ComputeRoutesResponse{}, apperr.Validation("origin and destination are required")
	}
	if len(req.IntermediateWaypoints) > 25 {
		return ComputeRoutesResponse{}, apperr.Validation("at most 25 intermediate waypoints are supported")
	}
	sku := ClassifyComputeRoutesSKU(req)
	mode := strings.ToUpper(strings.TrimSpace(req.TravelMode))
	if mode == "" {
		mode = "DRIVE"
	}
	pref := "ROUTING_PREFERENCE_TRAFFIC_UNAWARE"
	if req.TrafficAware {
		pref = "ROUTING_PREFERENCE_TRAFFIC_AWARE_OPTIMAL"
	}
	payload := map[string]any{
		"origin":            map[string]any{"address": req.Origin},
		"destination":       map[string]any{"address": req.Destination},
		"travelMode":        mode,
		"routingPreference": pref,
	}
	if len(req.IntermediateWaypoints) > 0 {
		wps := make([]map[string]any, 0, len(req.IntermediateWaypoints))
		for _, wp := range req.IntermediateWaypoints {
			wps = append(wps, map[string]any{"address": wp})
		}
		payload["intermediateWaypoints"] = wps
	}
	if req.LanguageCode != "" {
		payload["languageCode"] = req.LanguageCode
	}

	var raw struct {
		DistanceMeters int64  `json:"distanceMeters"`
		Duration       string `json:"duration"`
		Summary        string `json:"summary"`
		RetrievalToken string `json:"retrievalToken"`
	}
	if err := c.postJSON(ctx, c.cfg.MapsToolsBaseURL, "/v1:computeRoutes", payload, &raw); err != nil {
		return ComputeRoutesResponse{}, err
	}
	return ComputeRoutesResponse{
		SKU:            sku,
		DistanceMeters: raw.DistanceMeters,
		Duration:       raw.Duration,
		Summary:        raw.Summary,
		RetrievalToken: raw.RetrievalToken,
		SourceLinks: []SourceLink{{
			Title:    fmt.Sprintf("Route: %s -> %s", req.Origin, req.Destination),
			PlaceURL: "https://www.google.com/maps/dir/",
		}},
		Attribution: "Google Maps",
	}, nil
}

func (c *HTTPClient) SearchAlongRoute(ctx context.Context, req SearchAlongRouteRequest) (SearchPlacesResponse, error) {
	if strings.TrimSpace(req.TextQuery) == "" {
		return SearchPlacesResponse{}, apperr.Validation("textQuery is required")
	}
	if req.RetrievalToken == "" && req.EncodedPolyline == "" && (req.Origin == "" || req.Destination == "") {
		return SearchPlacesResponse{}, apperr.Validation("retrievalToken, encodedPolyline, or origin+destination is required")
	}
	payload := map[string]any{
		"textQuery":              req.TextQuery,
		"includeExtendedDetails": req.IncludeExtendedDetails,
	}
	if req.RetrievalToken != "" {
		payload["retrievalToken"] = req.RetrievalToken
	} else if req.EncodedPolyline != "" {
		payload["encodedPolyline"] = req.EncodedPolyline
	} else {
		payload["routeEndpoints"] = map[string]any{
			"origin":      map[string]any{"address": req.Origin},
			"destination": map[string]any{"address": req.Destination},
		}
	}
	if req.TravelMode != "" {
		payload["travelMode"] = strings.ToUpper(req.TravelMode)
	}
	if req.TrafficAware {
		payload["routingPreference"] = "ROUTING_PREFERENCE_TRAFFIC_AWARE_OPTIMAL"
	}
	if req.LanguageCode != "" {
		payload["languageCode"] = req.LanguageCode
	}

	var raw struct {
		Summary      string `json:"summary"`
		ContentToken string `json:"contentToken"`
		Places       []struct {
			PlaceID         string `json:"placeId"`
			DisplayName     string `json:"displayName"`
			GoogleMapsLinks struct {
				PlaceURL   string `json:"placeUrl"`
				ReviewsURL string `json:"reviewsUrl"`
			} `json:"googleMapsLinks"`
		} `json:"places"`
	}
	if err := c.postJSON(ctx, c.cfg.MapsToolsBaseURL, "/v1:searchAlongRoute", payload, &raw); err != nil {
		return SearchPlacesResponse{}, err
	}
	places := make([]GroundedPlace, 0, len(raw.Places))
	links := make([]SourceLink, 0, len(raw.Places))
	for _, p := range raw.Places {
		pURL := sanitizeHTTPSURL(p.GoogleMapsLinks.PlaceURL)
		if pURL == "" && p.PlaceID != "" {
			pURL = "https://www.google.com/maps/place/?q=place_id:" + url.QueryEscape(p.PlaceID)
		}
		rURL := sanitizeHTTPSURL(p.GoogleMapsLinks.ReviewsURL)
		places = append(places, GroundedPlace{
			PlaceID:    p.PlaceID,
			Name:       p.DisplayName,
			PlaceURL:   pURL,
			ReviewsURL: rURL,
		})
		if pURL != "" {
			links = append(links, SourceLink{
				Title:      p.DisplayName,
				PlaceID:    p.PlaceID,
				PlaceURL:   pURL,
				ReviewsURL: rURL,
			})
		}
	}
	return SearchPlacesResponse{
		SKU:          SKUPro,
		Summary:      raw.Summary,
		Places:       places,
		SourceLinks:  links,
		ContentToken: raw.ContentToken,
		TokenTTLSec:  600,
		Attribution:  "Google Maps",
	}, nil
}

func (c *HTTPClient) ComputeInsights(ctx context.Context, req AreaInsightsRequest) (AreaInsightsResponse, error) {
	if req.RadiusMeters <= 0 || req.RadiusMeters > 50000 {
		return AreaInsightsResponse{}, apperr.Validation("radiusMeters must be between 1 and 50000")
	}
	insights := []string{"INSIGHT_COUNT"}
	if req.IncludePlaces {
		insights = append(insights, "INSIGHT_PLACES")
	}
	types := req.IncludedTypes
	if len(types) == 0 {
		types = []string{"hospital", "pharmacy", "gas_station", "restaurant", "cafe"}
	}
	filter := map[string]any{
		"locationFilter": map[string]any{
			"circle": map[string]any{
				"latLng": map[string]any{
					"latitude":  req.CircleCenter.Latitude,
					"longitude": req.CircleCenter.Longitude,
				},
				"radius": int(req.RadiusMeters),
			},
		},
		"typeFilter": map[string]any{
			"includedTypes": types,
		},
	}
	if req.OperatingOnly {
		filter["operatingStatus"] = []string{"OPERATING_STATUS_OPERATIONAL"}
	}
	payload := map[string]any{
		"insights": insights,
		"filter":   filter,
	}
	var raw struct {
		Count        json.Number `json:"count"`
		PlaceInsights []struct {
			Place string `json:"place"`
		} `json:"placeInsights"`
	}
	if err := c.postJSON(ctx, c.cfg.AreaInsightsBaseURL, "/v1:computeInsights", payload, &raw); err != nil {
		return AreaInsightsResponse{}, err
	}
	count, _ := raw.Count.Int64()
	ids := make([]string, 0, len(raw.PlaceInsights))
	for _, pi := range raw.PlaceInsights {
		pid := strings.TrimPrefix(pi.Place, "places/")
		if pid != "" {
			ids = append(ids, pid)
		}
	}
	return AreaInsightsResponse{Count: count, PlaceIDs: ids}, nil
}

func (c *HTTPClient) LookupWeather(_ context.Context, _, _ float64) error {
	if !c.cfg.AllowWeatherTool {
		return apperr.Forbidden("lookup_weather is disabled by policy (46.7x cost markup); use EMAD METAR or direct Weather API")
	}
	return apperr.Validation("lookup_weather is not enabled in this build")
}
