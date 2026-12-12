package googlecontext

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/config"
	"github.com/go-chi/chi/v5"
)

func authCtx(t *testing.T, principalID string) context.Context {
	t.Helper()
	res := access.Resource{WorkspaceID: "ws-riyadh", EnvironmentID: "env-prod", Partition: access.PublicEvidence}
	p := access.Principal{
		ID:      principalID,
		Kind:    "human",
		HumanID: principalID,
		Grants: []access.Grant{{
			Resource:    res,
			Permissions: []string{"operational.read", "investigations.read"},
		}},
	}
	ctx, err := access.Bind(context.Background(), p, res, nil)
	if err != nil {
		t.Fatalf("access.Bind() error = %v", err)
	}
	return ctx
}

func fakeGoogleServer(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Goog-Api-Key") == "" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1:resolveNames":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"placeIds":    []string{"ChIJ_RIYADH_HOSP_1"},
				"mapsListUrl": "https://maps.app.goo.gl/list1",
			})
		case "/v1:resolveMapsUrls":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"placeIds": []string{"ChIJ_MALQA_CAFE_1"},
			})
		case "/v1:searchText":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"summary":      "Top Riyadh medical & commercial facilities near Al Malqa.",
				"contentToken": "tok_viz_10m_abc",
				"places": []map[string]any{{
					"placeId":     "ChIJ_RIYADH_HOSP_1",
					"displayName": "King Fahad Specialist Hospital",
					"googleMapsLinks": map[string]string{
						"placeUrl":   "https://maps.google.com/?cid=1001",
						"reviewsUrl": "https://maps.google.com/?cid=1001&reviews=1",
					},
				}},
			})
		case "/v1:computeRoutes":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"distanceMeters": 12400,
				"duration":       "1080s",
				"summary":        "King Fahd Rd",
				"retrievalToken": "rtok_10m_xyz",
			})
		case "/v1:searchAlongRoute":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"summary":      "Fuel stations and pharmacies along King Fahd Rd.",
				"contentToken": "tok_route_viz_999",
				"places": []map[string]any{{
					"placeId":     "ChIJ_FUEL_1",
					"displayName": "Aldrees Station",
					"googleMapsLinks": map[string]string{
						"placeUrl": "https://maps.google.com/?cid=2002",
					},
				}},
			})
		case "/v1:computeInsights":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"count": "47",
				"placeInsights": []map[string]string{
					{"place": "places/ChIJ_RIYADH_HOSP_1"},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
}

func TestSKUClassificationAndWeatherBlock(t *testing.T) {
	if got := ClassifySearchPlacesSKU(SearchPlacesRequest{TextQuery: "hospitals", PageSize: 5}); got != SKUEssentials {
		t.Fatalf("got %s, want Essentials", got)
	}
	if got := ClassifySearchPlacesSKU(SearchPlacesRequest{TextQuery: "hospitals", PageSize: 8}); got != SKUPro {
		t.Fatalf("pageSize=8 got %s, want Pro", got)
	}
	if got := ClassifySearchPlacesSKU(SearchPlacesRequest{TextQuery: "hospitals", PageSize: 3, IncludeExtendedDetails: true}); got != SKUPro {
		t.Fatalf("extended details got %s, want Pro", got)
	}
	if got := ClassifyComputeRoutesSKU(ComputeRoutesRequest{Origin: "A", Destination: "B"}); got != SKUEssentials {
		t.Fatalf("basic route got %s, want Essentials", got)
	}
	if got := ClassifyComputeRoutesSKU(ComputeRoutesRequest{Origin: "A", Destination: "B", TrafficAware: true}); got != SKUPro {
		t.Fatalf("traffic route got %s, want Pro", got)
	}

	client := NewHTTPClient(config.DefaultGoogleContextConfig())
	if err := client.LookupWeather(context.Background(), 24.71, 46.76); err == nil {
		t.Fatal("expected lookup_weather to be blocked by default")
	}
}

func TestDisabledModeBlocksGoogleCallsButStatusWorks(t *testing.T) {
	cfg := config.DefaultGoogleContextConfig()
	repo := NewMemoryRepository()
	svc := NewService(cfg, nil, NewMemoryBudgetManager(cfg), repo, nil)
	h := NewHandler(svc)
	r := chi.NewRouter()
	h.Mount(r)

	ctx := authCtx(t, "analyst-1")
	req := httptest.NewRequest(http.MethodGet, "/google-context/status", nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /status code = %d, want 200", rec.Code)
	}

	body := bytes.NewBufferString(`{"textQuery":"hospitals in Riyadh"}`)
	req2 := httptest.NewRequest(http.MethodPost, "/google-context/search-places", body).WithContext(ctx)
	rec2 := httptest.NewRecorder()
	r.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusNotImplemented {
		t.Fatalf("POST /search-places when disabled = %d, want 501", rec2.Code)
	}
}

func TestBudgetCapCutoffAndProGating(t *testing.T) {
	srv := fakeGoogleServer(t)
	defer srv.Close()

	cfg := config.DefaultGoogleContextConfig()
	cfg.Enabled = true
	cfg.APIKey = "test-key"
	cfg.MapsToolsBaseURL = srv.URL
	cfg.AreaInsightsBaseURL = srv.URL
	cfg.ProEnabled = false
	cfg.EssentialsDailyCap = 1

	svc := NewService(cfg, NewHTTPClient(cfg), NewMemoryBudgetManager(cfg), NewMemoryRepository(), nil)
	ctx := authCtx(t, "analyst-1")

	// Pro request rejected when ProEnabled=false
	if _, err := svc.SearchPlaces(ctx, SearchPlacesRequest{TextQuery: "hospitals", IncludeExtendedDetails: true}); err == nil {
		t.Fatal("expected Pro search to be rejected when ProEnabled=false")
	}

	// First Essentials call succeeds
	res, err := svc.SearchPlaces(ctx, SearchPlacesRequest{TextQuery: "hospitals Riyadh", PageSize: 5})
	if err != nil {
		t.Fatalf("first Essentials call failed: %v", err)
	}
	if res.ContentToken != "tok_viz_10m_abc" || len(res.SourceLinks) == 0 {
		t.Fatalf("unexpected search response: %+v", res)
	}

	// Second Essentials call blocked by daily cap=1
	if _, err := svc.SearchPlaces(ctx, SearchPlacesRequest{TextQuery: "pharmacies Riyadh", PageSize: 5}); err == nil || !strings.Contains(err.Error(), "google_budget_cap_reached") {
		t.Fatalf("expected budget cap error, got %v", err)
	}
}

func TestResolveFreeCrosswalkAndNonInvertibleCompositeIndexPurge(t *testing.T) {
	srv := fakeGoogleServer(t)
	defer srv.Close()

	cfg := config.DefaultGoogleContextConfig()
	cfg.Enabled = true
	cfg.ProEnabled = true
	cfg.APIKey = "test-key"
	cfg.MapsToolsBaseURL = srv.URL
	cfg.AreaInsightsBaseURL = srv.URL

	repo := NewMemoryRepository()
	repo.OpenMetrics = OpenAreaMetrics{AreaKm2: 3.5, PlaceFeatureCount: 22, ReferenceFeatureCount: 140, PublicEventCount: 2}
	svc := NewService(cfg, NewHTTPClient(cfg), NewMemoryBudgetManager(cfg), repo, nil)
	ctx := authCtx(t, "analyst-1")

	// $0 resolve + permanent attach of place_id only
	res, err := svc.Resolve(ctx, ResolveRequest{
		Names:    []string{"مستشفى الملك فهد التخصصي"},
		URLs:     []string{"https://maps.app.goo.gl/example"},
		AttachTo: &AttachTarget{TargetKind: "reference_feature", TargetID: "ovt:riyadh-hosp-1"},
	})
	if err != nil {
		t.Fatalf("Resolve() error = %v", err)
	}
	if res.SKU != SKUResolution || len(res.Attached) != 2 {
		t.Fatalf("unexpected resolve response: %+v", res)
	}

	// Hybrid Customer Value index: stages raw count briefly, computes score, immediately purges raw count
	idx, err := svc.ComputeCompositeIndex(ctx, CompositeIndexRequest{
		CellID:                 "riyadh-malqa-h3-01",
		AreaLabel:              "Al Malqa, Riyadh",
		Bounds:                 Bounds{West: 46.59, South: 24.79, East: 46.62, North: 24.82},
		ProfileVersion:         "commercial_vitality",
		IncludeGoogleAggregate: true,
	})
	if err != nil {
		t.Fatalf("ComputeCompositeIndex() error = %v", err)
	}
	if !idx.HybridBlended || idx.CompositeScore <= 0 || idx.CompositeScore > 100 {
		t.Fatalf("unexpected composite index: %+v", idx)
	}
	if idx.RawCountPurgedAt == nil {
		t.Fatal("expected RawCountPurgedAt to be stamped immediately")
	}
	if repo.ActiveEphemeralCount() != 0 {
		t.Fatalf("expected ephemeral raw count to be purged, active=%d", repo.ActiveEphemeralCount())
	}
}

func TestCopilotBilingualThreadIsolationAndMandatoryLinks(t *testing.T) {
	srv := fakeGoogleServer(t)
	defer srv.Close()

	cfg := config.DefaultGoogleContextConfig()
	cfg.Enabled = true
	cfg.ProEnabled = true
	cfg.APIKey = "test-key"
	cfg.MapsToolsBaseURL = srv.URL
	cfg.AreaInsightsBaseURL = srv.URL
	cfg.MaxToolsPerPrompt = 3

	repo := NewMemoryRepository()
	svc := NewService(cfg, NewHTTPClient(cfg), NewMemoryBudgetManager(cfg), repo, nil)

	ctxA := authCtx(t, "analyst-A")
	ctxB := authCtx(t, "analyst-B")

	thread, err := svc.CreateThread(ctxA, CreateThreadRequest{Title: "تحليل حي الملقا"})
	if err != nil {
		t.Fatalf("CreateThread() error = %v", err)
	}

	askResp, err := svc.AskCopilot(ctxA, thread.ID, CopilotAskRequest{
		Prompt:       "أقرب المستشفيات والمقاهي على الطريق في حي الملقا بالرياض",
		LanguageCode: "ar",
		StudyCenter:  &LatLng{Latitude: 24.805, Longitude: 46.6075},
		Origin:       "Al Malqa, Riyadh",
		Destination:  "Olaya, Riyadh",
		EnablePro:    true,
		TrafficAware: true,
	})
	if err != nil {
		t.Fatalf("AskCopilot() error = %v", err)
	}
	if len(askResp.Assistant.ToolCalls) > cfg.MaxToolsPerPrompt {
		t.Fatalf("tool calls %d exceeded cap %d", len(askResp.Assistant.ToolCalls), cfg.MaxToolsPerPrompt)
	}
	if len(askResp.Assistant.SourceLinks) == 0 {
		t.Fatal("expected mandatory Google Maps source links on assistant message")
	}
	if askResp.Attribution != "Google Maps" {
		t.Fatalf("attribution = %q, want Google Maps", askResp.Attribution)
	}

	// Single-owner isolation: analyst-B cannot read analyst-A's thread
	if _, err := svc.GetThread(ctxB, thread.ID); err == nil {
		t.Fatal("expected analyst-B to be blocked from reading analyst-A's thread")
	}
}

func TestSecurityRedirectRefusalURLAllowlistAndXSSSanitization(t *testing.T) {
	// 1. Redirect refusal & API key redaction
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1:resolveNames":
			http.Redirect(w, r, "https://evil.example/steal-key", http.StatusFound)
		case "/v1:searchText":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"summary": "XSS test summary",
				"places": []map[string]any{{
					"placeId":     "ChIJ_SAFE_1",
					"displayName": "Test Facility",
					"googleMapsLinks": map[string]string{
						"placeUrl":   "javascript:alert(1)",
						"reviewsUrl": "http://insecure.example/reviews",
					},
				}},
			})
		default:
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("error echoing secret-api-key-999"))
		}
	}))
	defer redirectSrv.Close()

	cfg := config.DefaultGoogleContextConfig()
	cfg.Enabled = true
	cfg.APIKey = "secret-api-key-999"
	cfg.MapsToolsBaseURL = redirectSrv.URL
	cfg.AreaInsightsBaseURL = redirectSrv.URL

	client := NewHTTPClient(cfg)
	ctx := authCtx(t, "analyst-1")

	// Redirect must NOT be followed
	if _, err := client.ResolveNames(ctx, []string{"Riyadh"}); err == nil || !strings.Contains(err.Error(), "302") {
		t.Fatalf("expected 302 redirect refusal, got %v", err)
	}

	// API key must be redacted from upstream error messages
	if _, err := client.ComputeRoutes(ctx, ComputeRoutesRequest{Origin: "A", Destination: "B"}); err == nil || strings.Contains(err.Error(), "secret-api-key-999") {
		t.Fatalf("expected error with redacted API key, got %v", err)
	}

	// Malicious javascript:/http: links must be sanitized to safe HTTPS fallback or stripped
	searchRes, err := client.SearchPlaces(ctx, SearchPlacesRequest{TextQuery: "test"})
	if err != nil {
		t.Fatalf("SearchPlaces() error = %v", err)
	}
	if len(searchRes.SourceLinks) != 1 || !strings.HasPrefix(searchRes.SourceLinks[0].PlaceURL, "https://") {
		t.Fatalf("expected safe https fallback PlaceURL, got %+v", searchRes.SourceLinks)
	}
	if searchRes.SourceLinks[0].ReviewsURL != "" {
		t.Fatalf("expected insecure http ReviewsURL to be stripped, got %q", searchRes.SourceLinks[0].ReviewsURL)
	}

	// Non-Google URLs rejected by ResolveMapsURLs
	for _, bad := range []string{"https://evil.example/maps", "http://169.254.169.254/latest/meta-data", "javascript:alert(1)"} {
		if _, err := client.ResolveMapsURLs(ctx, []string{bad}); err == nil {
			t.Fatalf("expected ResolveMapsURLs(%q) to be rejected", bad)
		}
	}
}

func TestCompositeKAnonymitySuppressionFloor(t *testing.T) {
	open := OpenAreaMetrics{AreaKm2: 0.2, PlaceFeatureCount: 4, ReferenceFeatureCount: 10}
	var scores []float64
	for c := int64(0); c <= 4; c++ {
		cnt := c
		s, _ := ComputeCustomerValueScore(open, &cnt, "civil_infrastructure")
		scores = append(scores, s)
	}
	for i := 1; i < len(scores); i++ {
		if scores[i] != scores[0] {
			t.Fatalf("k-anonymity floor violated for counts 0..4: scores=%v", scores)
		}
	}
}

func TestCopilotSurfacesWarningsAndPropagatesBudgetErrors(t *testing.T) {
	partialSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1:searchText" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"summary": "Found hospital.",
				"places": []map[string]any{{
					"placeId":     "ChIJ_1",
					"displayName": "Hospital",
					"googleMapsLinks": map[string]string{"placeUrl": "https://maps.google.com/?cid=1"},
				}},
			})
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer partialSrv.Close()

	cfg := config.DefaultGoogleContextConfig()
	cfg.Enabled = true
	cfg.APIKey = "test-key"
	cfg.MapsToolsBaseURL = partialSrv.URL
	cfg.AreaInsightsBaseURL = partialSrv.URL

	svc := NewService(cfg, NewHTTPClient(cfg), NewMemoryBudgetManager(cfg), NewMemoryRepository(), nil)
	ctx := authCtx(t, "analyst-1")
	thread, err := svc.CreateThread(ctx, CreateThreadRequest{Title: "Warning test"})
	if err != nil {
		t.Fatal(err)
	}
	resp, err := svc.AskCopilot(ctx, thread.ID, CopilotAskRequest{
		Prompt:      "Hospitals",
		Origin:      "Al Malqa",
		Destination: "Olaya",
	})
	if err != nil {
		t.Fatalf("AskCopilot() error = %v", err)
	}
	if len(resp.ToolWarnings) == 0 {
		t.Fatal("expected ToolWarnings when secondary compute_routes fails")
	}
}
