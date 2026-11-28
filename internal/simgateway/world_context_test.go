package simgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/publicingest"
	"github.com/go-chi/chi/v5"
)

func floatPtr(v float64) *float64 { return &v }
func boolPtr(v bool) *bool        { return &v }

func TestMetarWindAndIDWStationBlending(t *testing.T) {
	// Meteorological 270 deg (FROM West) -> blows toward +East
	wWest := metarWindToEnu(270, 10)
	if math.Abs(wWest[0]-10.0) > 0.05 || math.Abs(wWest[1]) > 0.05 {
		t.Fatalf("expected +10 East wind from 270 deg, got %v", wWest)
	}
	// Meteorological 0 deg (FROM North) -> blows toward -North (South)
	wNorth := metarWindToEnu(0, 8)
	if math.Abs(wNorth[0]) > 0.05 || math.Abs(wNorth[1]+8.0) > 0.05 {
		t.Fatalf("expected -8 North wind from 0 deg, got %v", wNorth)
	}

	// IDW blending should weight the closer station strongly and use conservative min visibility
	stations := []WorldStationWeather{
		{
			StationID:    "OERK",
			Lon:          46.70,
			Lat:          24.95,
			TemperatureC: floatPtr(38.0),
			AltimeterHPa: floatPtr(1008.0),
			WindSpeedMps: floatPtr(10.0),
			WindGustMps:  floatPtr(16.0),
			WindEnuMps:   metarWindToEnu(270, 10.0),
			VisibilityKm: floatPtr(4.0),
			ObservedAt:   "2026-11-28T10:00:00Z",
		},
		{
			StationID:    "OERY",
			Lon:          47.50,
			Lat:          25.50,
			TemperatureC: floatPtr(30.0),
			AltimeterHPa: floatPtr(1014.0),
			WindSpeedMps: floatPtr(2.0),
			WindEnuMps:   metarWindToEnu(90, 2.0),
			VisibilityKm: floatPtr(12.0),
			ObservedAt:   "2026-11-28T10:00:00Z",
		},
	}
	blended := blendStationsIDW(stations, 46.71, 24.96)
	if blended == nil || len(blended.StationIDs) != 2 {
		t.Fatalf("expected blended state with 2 stations, got %+v", blended)
	}
	if blended.WindEnuMps[0] < 8.0 {
		t.Fatalf("expected closer station OERK (+10 East) to dominate IDW wind, got %v", blended.WindEnuMps)
	}
	if blended.VisibilityKm == nil || *blended.VisibilityKm != 4.0 {
		t.Fatalf("expected conservative minimum visibility 4.0 km, got %v", blended.VisibilityKm)
	}
	if blended.WindGustSigmaMps == nil || *blended.WindGustSigmaMps < 5.0 {
		t.Fatalf("expected elevated gust sigma from 16 m/s gusts, got %v", blended.WindGustSigmaMps)
	}
}

func TestParsePublicEventHazardAndWithdrawn(t *testing.T) {
	firmsRaw := json.RawMessage(`{
		"evidenceId": "ev-firms-1",
		"sourceId": "nasa-firms",
		"knownAt": "2026-11-28T10:00:00Z",
		"qualityClass": "high",
		"attribution": "NASA FIRMS",
		"reported": {
			"type": "thermal_anomaly",
			"title": "FIRMS Fire Hotspot",
			"observedAt": "2026-11-28T09:50:00Z",
			"withdrawn": false,
			"position": {"lng": 46.72, "lat": 24.71},
			"properties": {"frp": 45.0}
		}
	}`)
	hz, ok := parsePublicEventHazard(firmsRaw, 0)
	if !ok {
		t.Fatalf("expected FIRMS hazard to parse")
	}
	if hz.Kind != "thermal_smoke_plume" || hz.ExtinctionBetaKmInv < 3.0 || !hz.RoadPassable {
		t.Fatalf("unexpected FIRMS hazard: %+v", hz)
	}

	floodRaw := json.RawMessage(`{
		"evidenceId": "ev-flood-1",
		"sourceId": "nasa-eonet",
		"reported": {
			"type": "flood",
			"title": "Flash Flood Zone",
			"withdrawn": false,
			"area": {"polygon": [{"lng": 46.6, "lat": 24.7}, {"lng": 46.62, "lat": 24.7}, {"lng": 46.61, "lat": 24.72}]}
		}
	}`)
	fl, ok := parsePublicEventHazard(floodRaw, 1)
	if !ok || fl.Kind != "flood_closure" || fl.RoadPassable || len(fl.PolygonWgs84) != 3 {
		t.Fatalf("unexpected flood hazard: ok=%v hz=%+v", ok, fl)
	}

	withdrawnRaw := json.RawMessage(`{
		"evidenceId": "ev-gone",
		"reported": {"type": "flood", "title": "Retracted", "withdrawn": true, "position": {"lng": 46.6, "lat": 24.7}}
	}`)
	if _, ok := parsePublicEventHazard(withdrawnRaw, 2); ok {
		t.Fatalf("withdrawn event must be skipped")
	}

	// Verify admissionAllowed enforces Enabled, AllowAnalysis, and non-expired Rights
	now := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	if _, ok := admissionAllowed([]byte(`{"enabled":true,"rights":{"allowAnalysis":true}}`), now); !ok {
		t.Fatalf("expected active admission with AllowAnalysis to pass")
	}
	if _, ok := admissionAllowed([]byte(`{"enabled":false,"rights":{"allowAnalysis":true}}`), now); ok {
		t.Fatalf("disabled admission must be withheld")
	}
	if _, ok := admissionAllowed([]byte(`{"enabled":true,"rights":{"allowAnalysis":false}}`), now); ok {
		t.Fatalf("admission without allowAnalysis must be withheld")
	}
	if _, ok := admissionAllowed([]byte(`{"enabled":true,"rights":{"allowAnalysis":true,"expiresAt":"2026-11-28T11:00:00Z"}}`), now); ok {
		t.Fatalf("expired admission must be withheld")
	}
}

func TestRebindPublicEvidenceAuthorizationAndOmissions(t *testing.T) {
	exRes := access.Resource{WorkspaceID: "ws-1", EnvironmentID: "env-1", Partition: access.ExerciseObservation, RunID: "run-1"}
	pubRes := access.Resource{WorkspaceID: "ws-1", EnvironmentID: "env-1", Partition: access.PublicEvidence}

	// Principal WITHOUT PUBLIC_EVIDENCE grant MUST fail RebindPublicEvidence
	restrictedPrincipal := access.Principal{
		ID:   "restricted-op",
		Kind: "human",
		Grants: []access.Grant{
			{Resource: exRes, Permissions: []string{"operational.read"}},
		},
	}
	restrictedCtx := bindPrincipal(t, context.Background(), restrictedPrincipal, exRes)
	if _, err := RebindPublicEvidence(restrictedCtx); err == nil {
		t.Fatalf("expected RebindPublicEvidence to fail for principal lacking PUBLIC_EVIDENCE grants")
	}

	// Principal WITH PUBLIC_EVIDENCE grant succeeds without elevating permissions
	authorizedPrincipal := access.Principal{
		ID:   "analyst-op",
		Kind: "human",
		Grants: []access.Grant{
			{Resource: exRes, Permissions: []string{"operational.read"}},
			{Resource: pubRes, Permissions: []string{"operational.read", "observations.read", "tracks.read"}},
		},
	}
	authCtx := bindPrincipal(t, context.Background(), authorizedPrincipal, exRes)
	rebound, err := RebindPublicEvidence(authCtx)
	if err != nil {
		t.Fatalf("expected RebindPublicEvidence to succeed: %v", err)
	}
	res, err := access.ResourceFrom(rebound)
	if err != nil || res.Partition != access.PublicEvidence {
		t.Fatalf("expected rebound partition PUBLIC_EVIDENCE, got %+v (err=%v)", res, err)
	}

	// Assembler with restricted principal gracefully records an omission without leaking data
	asm := NewWorldContextAssembler(nil, nil, nil, nil)
	b, err := asm.Assemble(restrictedCtx, WorldContextRequest{
		EnvironmentID: "owned-fixture-v1",
		Mode:          WorldModeFrozen,
	})
	if err != nil {
		t.Fatalf("assemble returned unexpected error: %v", err)
	}
	if len(b.Omissions) == 0 {
		t.Fatalf("expected explicit omission when database/public_evidence access is unavailable")
	}
}

func TestWorldContextSummarizeOverlayStoreHTTPAndLVCInjection(t *testing.T) {
	const secret = "world-test-secret-123"
	var mu sync.Mutex
	var capturedPayload map[string]any

	workerHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/health" && r.Header.Get(workerSecretHeader) != secret {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/sim/environments":
			_, _ = w.Write([]byte(`{"environments":[{"id":"owned-fixture-v1","boundsWgs84":[46.60,24.65,46.75,24.78]}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/sim/runs":
			var req map[string]any
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			capturedPayload = req
			mu.Unlock()
			jid, _ := req["jobId"].(string)
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jobId":         jid,
				"environmentId": "owned-fixture-v1",
				"title":         "World Sim",
				"status":        "completed",
				"completedAt":   time.Now().UTC().Format(time.RFC3339),
			})
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/api/sim/runs/") && strings.HasSuffix(r.URL.Path, "/replay.json"):
			_, _ = w.Write([]byte(`{"schema":"emad.sim-replay.v1","runs":{"earliest":{"observations":{}}}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/salvo/sessions":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"sessionId":"sess_lvc_1","durationS":60,"policy":"combinatorial_wta","tick":0,"virtualTimeS":0,"observation":{"tracks":[],"batteries":[]}}`))
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/salvo/sessions/") && strings.HasSuffix(r.URL.Path, "/stop"):
			_, _ = w.Write([]byte(`{"status":"stopped"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	blobs := newMemBlobStore()
	svc := NewService("http://sim-worker.local", secret, 2, true, nil, blobs, nil)
	svc.Worker.HTTP = &http.Client{Transport: handlerTransport(workerHandler)}
	defer svc.Close()

	router := chi.NewRouter()
	svc.Mount(router)

	// 1. Summary & GeoJSON overlay generation
	sampleBundle := WorldContextBundle{
		Schema:        SchemaWorldContext,
		Mode:          WorldModeFrozen,
		TemporalLens:  "latest",
		EnvironmentID: "owned-fixture-v1",
		CapturedAt:    "2026-11-28T10:00:00Z",
		EnableTraffic: true,
		EnableWeather: true,
		EnableHazards: true,
		Traffic: []WorldTrafficTrack{
			{ID: "air-1", Callsign: "SVA202", Kind: "civilian_airliner", EpistemicOrigin: OriginObserved, Lon: 46.68, Lat: 24.71, AltM: 1800, SpeedMps: 150, HeadingDeg: 90, IffCooperative: true},
			{ID: "sea-1", Callsign: "MV GULF", Kind: "commercial_vessel", EpistemicOrigin: OriginObserved, Lon: 46.70, Lat: 24.69, AltM: 2, SpeedMps: 7, HeadingDeg: 180, IffCooperative: true},
		},
		Weather: &WorldWeatherState{
			EpistemicOrigin: OriginObserved,
			StationIDs:      []string{"OERK"},
			WindSpeedMps:    floatPtr(9.5),
			VisibilityKm:    floatPtr(6.5),
			Stations: []WorldStationWeather{
				{StationID: "OERK", Lon: 46.70, Lat: 24.72, WindSpeedMps: floatPtr(9.5), VisibilityKm: floatPtr(6.5)},
			},
		},
		Hazards: []WorldHazardZone{
			{ID: "smoke-1", Kind: "thermal_smoke_plume", Title: "Smoke Plume", Lon: 46.69, Lat: 24.71, RadiusM: 400, PlumeTopAglM: 600, ExtinctionBetaKmInv: 3.5, RoadPassable: true, RoadSpeedScale: 0.7, EpistemicOrigin: OriginObserved},
			{ID: "flood-1", Kind: "flood_closure", Title: "Flood", Lon: 46.66, Lat: 24.70, RadiusM: 500, PolygonWgs84: [][]float64{{46.65, 24.69}, {46.67, 24.69}, {46.66, 24.71}}, RoadPassable: false, RoadSpeedScale: 0.0, EpistemicOrigin: OriginObserved},
		},
	}
	sampleBundle.ContextSha256 = hashWorldBundle(sampleBundle)
	summary := SummarizeWorldBundle(sampleBundle)
	if summary.TrafficObservedCount != 2 || summary.SmokePlumeCount != 1 || summary.RoadHazardCount != 2 {
		t.Fatalf("unexpected world provenance summary: %+v", summary)
	}
	overlay := BuildWorldOverlayGeoJSON(sampleBundle)
	feats := overlay["features"].([]map[string]any)
	if len(feats) != 5 {
		t.Fatalf("expected 5 GeoJSON overlay features (2 traffic + 1 station + 2 hazards), got %d", len(feats))
	}

	// 2. Store snapshot save/get/list + S3 blob persistence
	snapRec := svc.Store.SaveWorldSnapshot(context.Background(), sampleBundle, "Frozen Riyadh Test", "test-user")
	if snapRec.BundleBlobKey == "" {
		t.Fatalf("expected snapshot bundle to be persisted to S3")
	}
	loaded, ok := svc.Store.GetWorldSnapshot(context.Background(), snapRec.ID)
	if !ok || loaded.ContentSha256 != sampleBundle.ContextSha256 || loaded.Bundle == nil {
		t.Fatalf("failed to reload saved snapshot: ok=%v loaded=%+v", ok, loaded)
	}
	list := svc.Store.ListWorldSnapshots(context.Background(), "owned-fixture-v1")
	if len(list) != 1 || list[0].ID != snapRec.ID {
		t.Fatalf("unexpected snapshot list: %+v", list)
	}

	// 3. HTTP endpoints: preview + snapshots CRUD
	recPrev := httptest.NewRecorder()
	reqPrev := httptest.NewRequest(http.MethodPost, "/sim-platform/world-context/preview", bytes.NewBufferString(`{"environmentId":"owned-fixture-v1","mode":"frozen_snapshot","snapshotId":"`+snapRec.ID+`"}`))
	router.ServeHTTP(recPrev, reqPrev)
	if recPrev.Code != http.StatusOK {
		t.Fatalf("expected 200 for world-context preview, got %d: %s", recPrev.Code, recPrev.Body.String())
	}
	var prevResp WorldContextPreviewResponse
	if err := json.Unmarshal(recPrev.Body.Bytes(), &prevResp); err != nil {
		t.Fatalf("decode preview response: %v", err)
	}
	if prevResp.Provenance.TrafficObservedCount != 2 || !prevResp.GatewayConnected {
		t.Fatalf("unexpected preview response: %+v", prevResp.Provenance)
	}

	recGet := httptest.NewRecorder()
	router.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/sim-platform/world-context/snapshots/"+snapRec.ID, nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("expected 200 for snapshot get, got %d", recGet.Code)
	}

	// 4. Scheduler pre-run worldContextBundle injection & RunRecord metadata persistence
	runBody := map[string]any{
		"environmentId": "owned-fixture-v1",
		"worldContext": map[string]any{
			"mode":       WorldModeFrozen,
			"snapshotId": snapRec.ID,
		},
	}
	rawRunBody, _ := json.Marshal(runBody)
	recRun := httptest.NewRecorder()
	router.ServeHTTP(recRun, httptest.NewRequest(http.MethodPost, "/sim-platform/sim/runs", bytes.NewReader(rawRunBody)))
	if recRun.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for sim run, got %d: %s", recRun.Code, recRun.Body.String())
	}
	var runRec RunRecord
	_ = json.Unmarshal(recRun.Body.Bytes(), &runRec)
	if runRec.WorldContextMode != WorldModeFrozen || runRec.WorldContextSha256 != sampleBundle.ContextSha256 || runRec.WorldContextBlobKey == "" {
		t.Fatalf("expected RunRecord to carry world context metadata + S3 blob key: %+v", runRec)
	}

	// Wait briefly for scheduler worker goroutine to dispatch to mock worker
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		got := capturedPayload
		mu.Unlock()
		if got != nil {
			if _, hasBundle := got["worldContextBundle"]; !hasBundle {
				t.Fatalf("expected scheduler to inject worldContextBundle into worker payload, got %+v", got)
			}
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	// 5. SessionCoordinator Live LVC delta injection, deduplication, and immutable ledger S3 persistence + HTTP retrieval
	sess := &liveSession{
		id:        "sess_lvc_test",
		status:    "running",
		worldMode: WorldModeLiveLVC,
		worldReq:  &WorldContextRequest{EnvironmentID: "owned-fixture-v1", Mode: WorldModeLiveLVC, Bounds: &publicingest.Bounds{West: 46.6, South: 24.6, East: 46.8, North: 24.8}},
		subs:      map[chan LiveSessionSnapshot]struct{}{},
	}
	svc.Sessions.mu.Lock()
	svc.Sessions.sessions[sess.id] = sess
	svc.Sessions.mu.Unlock()
	svc.Sessions.applyWorldDelta(sess, sampleBundle)
	// Applying identical hash a second time must be idempotent (no duplicate command or ledger entry)
	svc.Sessions.applyWorldDelta(sess, sampleBundle)

	if len(sess.worldLedger) != 1 {
		t.Fatalf("expected 1 ledger entry after deduped world delta, got %d", len(sess.worldLedger))
	}
	if len(sess.pendingCmds) != 1 || sess.pendingCmds[0].Kind != "SYNC_WORLD_CONTEXT" {
		t.Fatalf("expected 1 SYNC_WORLD_CONTEXT command enqueued, got %+v", sess.pendingCmds)
	}
	svc.Sessions.persistLedgerOnce(context.Background(), sess)
	if !sess.ledgerSaved {
		t.Fatalf("expected world context ledger to be marked saved")
	}
	foundLedger := false
	blobs.mu.RLock()
	for k := range blobs.data {
		if strings.HasPrefix(k, "sim-world-ledgers/"+sess.id+"/") {
			foundLedger = true
			break
		}
	}
	blobs.mu.RUnlock()
	if !foundLedger {
		t.Fatalf("expected persisted world ledger blob in S3 under sim-world-ledgers/%s/", sess.id)
	}

	recLedger := httptest.NewRecorder()
	router.ServeHTTP(recLedger, httptest.NewRequest(http.MethodGet, "/sim-platform/sessions/"+sess.id+"/world-ledger", nil))
	if recLedger.Code != http.StatusOK {
		t.Fatalf("expected 200 for session world-ledger endpoint, got %d: %s", recLedger.Code, recLedger.Body.String())
	}
	var ledgerResp struct {
		Schema     string            `json:"schema"`
		SessionID  string            `json:"sessionId"`
		WorldMode  string            `json:"worldMode"`
		BlobKey    string            `json:"blobKey"`
		EntryCount int               `json:"entryCount"`
		Entries    []json.RawMessage `json:"entries"`
	}
	if err := json.Unmarshal(recLedger.Body.Bytes(), &ledgerResp); err != nil {
		t.Fatalf("decode world-ledger response: %v", err)
	}
	if ledgerResp.Schema != "emad.world-context-ledger.v1" || ledgerResp.SessionID != sess.id || ledgerResp.EntryCount != 1 || ledgerResp.BlobKey == "" || len(ledgerResp.Entries) != 1 {
		t.Fatalf("unexpected world-ledger response: %+v", ledgerResp)
	}
	_ = boolPtr(true)
}
