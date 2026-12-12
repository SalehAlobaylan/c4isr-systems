package integration

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/app"
	"github.com/SalehAlobaylan/c4isr-systems/internal/googlecontext"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/config"
	"github.com/SalehAlobaylan/c4isr-systems/internal/publicingest"
	"github.com/SalehAlobaylan/c4isr-systems/internal/reference"
)

func TestGoogleComplianceConstraintsRLSAndPurger(t *testing.T) {
	f := newPublicFixture(t)
	ctx := context.Background()

	// 1. Verify >30-day ephemeral_google_cache TTL is rejected by PostgreSQL CHECK constraint.
	_, err := f.h.pool.Exec(ctx, `
		INSERT INTO ephemeral_google_cache(id, scope_id, cache_kind, request_hash, payload_json, created_at, expires_at)
		VALUES('geph_bad_ttl', $1, 'agent_eval', 'hash1', '{}'::jsonb, clock_timestamp(), clock_timestamp() + interval '31 days')`,
		f.resource.ID(),
	)
	if err == nil {
		t.Fatal("expected >30 day ephemeral_google_cache insert to fail CHECK constraint")
	}

	// 2. Verify >730-day google_research_threads TTL is rejected by PostgreSQL CHECK constraint.
	_, err = f.h.pool.Exec(ctx, `
		INSERT INTO google_research_threads(id, scope_id, author_principal_id, title, created_at, updated_at, expires_at)
		VALUES('gthread_bad_ttl', $1, 'analyst-a', 'Too long', clock_timestamp(), clock_timestamp(), clock_timestamp() + interval '731 days')`,
		f.resource.ID(),
	)
	if err == nil {
		t.Fatal("expected >730 day google_research_threads insert to fail CHECK constraint")
	}

	// 3. Verify single-owner RLS isolation on google_research_threads via HTTP endpoints.
	tokA := scopeToken(t, f.h, "analyst-a", f.resource, []string{"operational.read"}, nil)
	tokB := scopeToken(t, f.h, "analyst-b", f.resource, []string{"operational.read"}, nil)

	code, created := scopeRequest(t, f.h, tokA, "POST", "/api/v1/google-context/threads", map[string]any{
		"title": "Riyadh Al Malqa Study",
	}, nil)
	if code != 201 {
		t.Fatalf("create thread as analyst-a: %d %v", code, created)
	}
	threadID := created["id"].(string)

	// 3b. Verify >730-day google_research_messages TTL is rejected by PostgreSQL CHECK constraint.
	_, err = f.h.pool.Exec(ctx, `
		INSERT INTO google_research_messages(id, thread_id, scope_id, author_principal_id, role, prompt_text, created_at, expires_at)
		VALUES('gmsg_bad_ttl', $1, $2, 'analyst-a', 'user', 'hi', clock_timestamp(), clock_timestamp() + interval '731 days')`,
		threadID, f.resource.ID(),
	)
	if err == nil {
		t.Fatal("expected >730 day google_research_messages insert to fail CHECK constraint")
	}

	// Analyst B must NOT see Analyst A's thread.
	codeB, _ := scopeRequest(t, f.h, tokB, "GET", "/api/v1/google-context/threads/"+threadID, nil, nil)
	if codeB != 404 {
		t.Fatalf("expected analyst-b GET on analyst-a thread to return 404 under RLS, got %d", codeB)
	}

	// 4. Verify emad_purge_expired_google_context() deletes expired cache, messages, and threads
	//    AND stamps area_composite_indices.raw_count_purged_at.
	past := time.Now().UTC().Add(-2 * time.Hour)
	expired := time.Now().UTC().Add(-1 * time.Hour)
	_, err = f.h.pool.Exec(ctx, `
		INSERT INTO ephemeral_google_cache(id, scope_id, cache_kind, request_hash, payload_json, created_at, expires_at)
		VALUES('geph_expired_1', $1, 'aggregate_poi_count', 'hash_exp', '{"count":12}'::jsonb, $2, $3)`,
		f.resource.ID(), past, expired,
	)
	if err != nil {
		t.Fatalf("insert expired ephemeral row: %v", err)
	}
	_, err = f.h.pool.Exec(ctx, `
		INSERT INTO area_composite_indices(id, scope_id, cell_id, area_label, geom, profile_version, formula_version, composite_score, activity_band, raw_count_cache_id, created_by)
		VALUES('gcomp_stamp_1', $1, 'cell-1', 'Riyadh', ST_MakeEnvelope(46.73, 24.68, 46.79, 24.74, 4326), 'civil_infrastructure', 'emad.composite-activity.v1', 52.5, 'moderate', 'geph_expired_1', 'analyst-a')`,
		f.resource.ID(),
	)
	if err != nil {
		t.Fatalf("insert composite row awaiting purge stamp: %v", err)
	}
	_, err = f.h.pool.Exec(ctx, `
		INSERT INTO google_research_threads(id, scope_id, author_principal_id, title, created_at, updated_at, expires_at)
		VALUES('gthread_exp_1', $1, 'analyst-a', 'Expired', $2, $2, $3)`,
		f.resource.ID(), past, expired,
	)
	if err != nil {
		t.Fatalf("insert expired thread: %v", err)
	}
	_, err = f.h.pool.Exec(ctx, `
		INSERT INTO google_research_messages(id, thread_id, scope_id, author_principal_id, role, prompt_text, created_at, expires_at)
		VALUES('gmsg_exp_1', 'gthread_exp_1', $1, 'analyst-a', 'user', 'old', $2, $3)`,
		f.resource.ID(), past, expired,
	)
	if err != nil {
		t.Fatalf("insert expired message: %v", err)
	}

	stats, err := googlecontext.RunPurgeOnce(ctx, f.h.pool)
	if err != nil {
		t.Fatalf("RunPurgeOnce() error = %v", err)
	}
	if stats.PurgedCache < 1 || stats.PurgedMessages < 1 || stats.PurgedThreads < 1 {
		t.Fatalf("expected >=1 purged cache, message, and thread; got %+v", stats)
	}

	var stamped bool
	if err := f.h.pool.QueryRow(ctx, `SELECT raw_count_purged_at IS NOT NULL FROM area_composite_indices WHERE id = 'gcomp_stamp_1'`).Scan(&stamped); err != nil || !stamped {
		t.Fatalf("expected area_composite_indices.raw_count_purged_at to be stamped by purger, stamped=%v err=%v", stamped, err)
	}
}

func TestGoogleContextEndToEndEnabledPipelineAndIsolation(t *testing.T) {
	fakeGoogle := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1:resolveNames":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"placeIds":    []string{"ChIJ_RIYADH_HOSP_E2E"},
				"mapsListUrl": "https://maps.app.goo.gl/riyadhlist",
			})
		case "/v1:searchText":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"summary":      "مستشفى الملك فهد التخصصي في الرياض.",
				"contentToken": "tok_e2e_10m",
				"places": []map[string]any{{
					"placeId":     "ChIJ_RIYADH_HOSP_E2E",
					"displayName": "King Fahad Specialist Hospital",
					"googleMapsLinks": map[string]string{
						"placeUrl":   "https://maps.google.com/?cid=9001",
						"reviewsUrl": "https://maps.google.com/?cid=9001&reviews=1",
					},
				}},
			})
		case "/v1:computeInsights":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"count": "38",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer fakeGoogle.Close()

	gcCfg := config.DefaultGoogleContextConfig()
	gcCfg.Enabled = true
	gcCfg.ProEnabled = true
	gcCfg.APIKey = "e2e-test-key"
	gcCfg.MapsToolsBaseURL = fakeGoogle.URL
	gcCfg.AreaInsightsBaseURL = fakeGoogle.URL
	gcCfg.EssentialsDailyCap = 2

	h := newConfiguredHarness(t, func(cfg *config.Config) {
		cfg.GoogleContext = gcCfg
	}, app.WithGoogleContextClient(googlecontext.NewHTTPClient(gcCfg)))

	scopeA := access.Resource{WorkspaceID: "ws-riyadh-a", EnvironmentID: "env-a", Partition: access.PublicEvidence}
	scopeB := access.Resource{WorkspaceID: "ws-riyadh-b", EnvironmentID: "env-b", Partition: access.PublicEvidence}

	// Admit a real Layer-1 open place feature inside Riyadh Priority AOI (46.732-46.792 E, 24.684-24.744 N)
	store := access.NewStore(h.pool)
	admin := access.Bootstrap(context.Background())
	if err := store.CreateHuman(admin, "manager-a", "operator-01", access.Grant{
		Resource:    scopeA,
		Permissions: []string{"operational.read", "sources.read", "sources.manage"},
	}); err != nil {
		t.Fatalf("create human manager-a: %v", err)
	}
	_, managerA, err := store.IssueCredential(admin, "manager-a", scopeA, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("issue manager-a credential: %v", err)
	}

	// Create source record in scope A
	code, srcBody := scopeRequest(t, h, managerA, "POST", "/api/v1/sources", map[string]any{
		"id": "overture-riyadh", "name": "Overture Riyadh Places", "type": "external",
	}, nil)
	if code != 201 {
		t.Fatalf("create source: %d %v", code, srcBody)
	}
	sourceID := srcBody["id"].(string)
	analystA := scopeToken(t, h, "analyst-a", scopeA, []string{"sources.read", "operational.read"}, []string{sourceID})
	analystB := scopeToken(t, h, "analyst-b", scopeB, []string{"sources.read", "operational.read"}, []string{sourceID})

	rawGeo := []byte(`{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Point","coordinates":[46.7617,24.7144]},"properties":{"key":"ovt:riyadh-hosp-1","kind":"place","name":"King Fahad Specialist Hospital"}}]}`)
	allow := true
	rights := publicingest.Rights{
		ID:                "rights:overture:v2026.12",
		RetainRaw:         true,
		AllowAnalysis:     true,
		Attribution:       "Overture Maps Places (CDLA-Permissive-2.0)",
		TermsURL:          "https://cdla.dev/permissive-2-0/",
		LegalBasis:        "CDLA-Permissive-2.0 open geographic dataset",
		OutputPermissions: &publicingest.OutputPermissions{GeographicContextExport: &allow},
	}
	edIn := reference.GeographyInput{
		SourceID: sourceID,
		Label:    "Overture Riyadh Batch 1",
		Version:  "v2026.12",
		Rights:   rights,
		Receipt:  json.RawMessage(`{"schema":"emad.open-places-normalized.v1","sourceSha256":"` + strings.Repeat("a", 64) + `"}`),
		SHA256:   reference.Hash(rawGeo),
		Artifact: rawGeo,
	}
	code, edResp := scopeRequest(t, h, managerA, "POST", "/api/v1/geography/editions", edIn, nil)
	if code != 201 {
		t.Fatalf("admit Layer-1 open place edition: %d %v", code, edResp)
	}

	// 1. Compute hybrid Customer Value composite index on real PostGIS:
	//    verifies QueryOpenAreaMetrics reads geographic_regions.geometry (>=1 place)
	//    AND immediately purges ephemeral_google_cache!
	code, compResp := scopeRequest(t, h, analystA, "POST", "/api/v1/google-context/composite-indices", map[string]any{
		"cellId":                 "riyadh-core-01",
		"areaLabel":              "Riyadh Priority AOI",
		"bounds":                 map[string]float64{"west": 46.732, "south": 24.684, "east": 46.792, "north": 24.744},
		"profileVersion":         "civil_infrastructure",
		"includeGoogleAggregate": true,
	}, nil)
	if code != 201 {
		t.Fatalf("POST /composite-indices: %d %v", code, compResp)
	}
	openMetrics := compResp["openMetrics"].(map[string]any)
	if openMetrics["placeFeatureCount"].(float64) < 1 {
		t.Fatalf("expected PostGIS QueryOpenAreaMetrics placeFeatureCount >= 1, got %v", openMetrics)
	}
	if compResp["hybridBlended"] != true || compResp["rawCountPurgedAt"] == nil {
		t.Fatalf("expected hybridBlended=true and rawCountPurgedAt non-nil, got %v", compResp)
	}
	var remainingEphemeral int
	if err := h.pool.QueryRow(context.Background(), `SELECT count(*) FROM ephemeral_google_cache`).Scan(&remainingEphemeral); err != nil || remainingEphemeral != 0 {
		t.Fatalf("expected 0 rows in ephemeral_google_cache after immediate purge, got %d (err=%v)", remainingEphemeral, err)
	}

	// 2. $0 Resolve + permanent place_id link + cross-scope RLS isolation (Scope A vs Scope B)
	code, resResp := scopeRequest(t, h, analystA, "POST", "/api/v1/google-context/resolve", map[string]any{
		"names":    []string{"مستشفى الملك فهد التخصصي"},
		"attachTo": map[string]string{"targetKind": "reference_feature", "targetId": "ovt:riyadh-hosp-1"},
	}, nil)
	if code != 200 {
		t.Fatalf("POST /resolve: %d %v", code, resResp)
	}
	code, linksA := scopeRequest(t, h, analystA, "GET", "/api/v1/google-context/links?targetKind=reference_feature&targetId=ovt:riyadh-hosp-1", nil, nil)
	if code != 200 || linksA["total"].(float64) != 1 {
		t.Fatalf("expected 1 link in scope A, got %d %v", code, linksA)
	}
	code, linksB := scopeRequest(t, h, analystB, "GET", "/api/v1/google-context/links?targetKind=reference_feature&targetId=ovt:riyadh-hosp-1", nil, nil)
	if code != 200 || linksB["total"].(float64) != 0 {
		t.Fatalf("expected 0 links visible in scope B under RLS, got %d %v", code, linksB)
	}

	// 3. Real PostgreSQL google_sku_budgets enforcement (EssentialsDailyCap=2)
	for i := 1; i <= 2; i++ {
		code, searchResp := scopeRequest(t, h, analystA, "POST", "/api/v1/google-context/search-places", map[string]any{
			"textQuery": "hospitals Riyadh", "pageSize": 5,
		}, nil)
		if code != 200 {
			t.Fatalf("Essentials call %d expected 200, got %d %v", i, code, searchResp)
		}
	}
	code, capResp := scopeRequest(t, h, analystA, "POST", "/api/v1/google-context/search-places", map[string]any{
		"textQuery": "hospitals Riyadh", "pageSize": 5,
	}, nil)
	if code != 409 {
		t.Fatalf("3rd Essentials call expected 409 budget cap, got %d %v", code, capResp)
	}

	// 4. Verify geography/regions never contains any google_* leakage
	code, geoRegions := scopeRequest(t, h, analystA, "GET", "/api/v1/geography/regions?kind=place", nil, nil)
	if code != 200 {
		t.Fatalf("GET /geography/regions: %d %v", code, geoRegions)
	}
	geoBytes, _ := json.Marshal(geoRegions)
	if strings.Contains(string(geoBytes), "ChIJ_RIYADH_HOSP_E2E") || strings.Contains(string(geoBytes), "tok_e2e_10m") {
		t.Fatalf("unexpected Google content leakage in /geography/regions: %s", string(geoBytes))
	}
}
