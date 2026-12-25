package operational

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/alerts"
	"github.com/SalehAlobaylan/c4isr-systems/internal/events"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	platformdb "github.com/SalehAlobaylan/c4isr-systems/internal/platform/db"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/ids"
	"github.com/SalehAlobaylan/c4isr-systems/internal/publicingest"
	"github.com/jackc/pgx/v5"
)

type SolutionRun struct {
	ID            string          `json:"id"`
	SolutionKind  string          `json:"solutionKind"`
	DataOrigin    string          `json:"dataOrigin"`
	Corridor      string          `json:"corridor"`
	Summary       map[string]any  `json:"summary"`
	GeoJSON       json.RawMessage `json:"geojson"`
	AlertsEmitted int             `json:"alertsEmitted"`
	ModelSHA256   string          `json:"modelSha256,omitempty"`
	ReceiptSHA256 string          `json:"receiptSha256"`
	CreatedBy     string          `json:"createdBy"`
	CreatedAt     time.Time       `json:"createdAt"`
	Details       map[string]any  `json:"details,omitempty"`
}

type RoadTriageRequest struct {
	Corridor string `json:"corridor"`
}

type MaritimeMDARequest struct {
	Corridor       string `json:"corridor"`
	WatchboxID     string `json:"watchboxId"`
	SimulateAISGap bool   `json:"simulateAisGap"`
}

type OilSlickRequest struct {
	Corridor        string   `json:"corridor"`
	SlickLat        *float64 `json:"slickLat,omitempty"`
	SlickLon        *float64 `json:"slickLon,omitempty"`
	WindSpeedMps    *float64 `json:"windSpeedMps,omitempty"`
	WindFromDeg     *float64 `json:"windFromDeg,omitempty"`
	CurrentSpeedMps *float64 `json:"currentSpeedMps,omitempty"`
	CurrentToDeg    *float64 `json:"currentToDeg,omitempty"`
	FAIAlgalScore   *float64 `json:"faiAlgalScore,omitempty"`
}

type DesertMobilityRequest struct {
	Corridor          string   `json:"corridor"`
	DustVisibilityKm  *float64 `json:"dustVisibilityKm,omitempty"`
	WetnessMultiplier *float64 `json:"wetnessMultiplier,omitempty"`
}

type GNSSEWRequest struct {
	WindowMinutes int `json:"windowMinutes"`
}

type RoadVerdict struct {
	ID          string    `json:"id"`
	Corridor    string    `json:"corridor"`
	SegmentID   string    `json:"segmentId"`
	Verdict     string    `json:"verdict"`
	Notes       string    `json:"notes"`
	InspectorID string    `json:"inspectorId"`
	RecordedAt  time.Time `json:"recordedAt"`
}

type RecordRoadVerdictInput struct {
	Corridor  string `json:"corridor"`
	SegmentID string `json:"segmentId"`
	Verdict   string `json:"verdict"`
	Notes     string `json:"notes"`
}

func (s *Service) persistRun(ctx context.Context, kind, dataOrigin, corridor string, summary map[string]any, details map[string]any, geojsonRaw json.RawMessage, alertsEmitted int, modelSha, receiptSha string) (SolutionRun, error) {
	p, _, _ := access.From(ctx)
	actor := p.ID
	if actor == "" {
		actor = "system:operational"
	}
	id := ids.New("oprun")
	if len(geojsonRaw) == 0 {
		geojsonRaw = json.RawMessage(`{"type":"FeatureCollection","features":[]}`)
	}
	if details == nil {
		details = map[string]any{}
	}
	sumRaw, _ := json.Marshal(summary)
	detRaw, _ := json.Marshal(details)
	now := time.Now().UTC()
	_, err := platformdb.Scoped(s.Pool).Exec(ctx, `
		INSERT INTO operational_solution_runs(id, solution_kind, data_origin, corridor, summary, details, geojson, alerts_emitted, model_sha256, receipt_sha256, created_by, created_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
		id, kind, dataOrigin, corridor, sumRaw, detRaw, geojsonRaw, alertsEmitted, modelSha, receiptSha, actor, now,
	)
	if err != nil {
		return SolutionRun{}, err
	}
	return SolutionRun{
		ID:            id,
		SolutionKind:  kind,
		DataOrigin:    dataOrigin,
		Corridor:      corridor,
		Summary:       summary,
		Details:       details,
		GeoJSON:       geojsonRaw,
		AlertsEmitted: alertsEmitted,
		ModelSHA256:   modelSha,
		ReceiptSHA256: receiptSha,
		CreatedBy:     actor,
		CreatedAt:     now,
	}, nil
}

func (s *Service) GetLatestRun(ctx context.Context, kind string) (*SolutionRun, error) {
	if err := requirePublic(ctx); err != nil {
		return nil, err
	}
	var run SolutionRun
	var sumRaw, detRaw, geoRaw []byte
	err := platformdb.Scoped(s.Pool).QueryRow(ctx, `
		SELECT id, solution_kind, data_origin, corridor, summary, details, geojson, alerts_emitted, model_sha256, receipt_sha256, created_by, created_at
		FROM operational_solution_runs
		WHERE solution_kind = $1
		ORDER BY created_at DESC
		LIMIT 1`, kind).Scan(
		&run.ID, &run.SolutionKind, &run.DataOrigin, &run.Corridor, &sumRaw, &detRaw, &geoRaw,
		&run.AlertsEmitted, &run.ModelSHA256, &run.ReceiptSHA256, &run.CreatedBy, &run.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(sumRaw, &run.Summary)
	_ = json.Unmarshal(detRaw, &run.Details)
	run.GeoJSON = geoRaw
	if kind == "road_triage" && run.Details != nil {
		s.overlayRoadVerdicts(ctx, &run)
	}
	return &run, nil
}

func (s *Service) ListRuns(ctx context.Context, kind string, limit int) ([]SolutionRun, error) {
	if err := requirePublic(ctx); err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 50 {
		limit = 20
	}
	var rows pgx.Rows
	var err error
	if strings.TrimSpace(kind) != "" {
		rows, err = platformdb.Scoped(s.Pool).Query(ctx, `
			SELECT id, solution_kind, data_origin, corridor, summary, details, geojson, alerts_emitted, model_sha256, receipt_sha256, created_by, created_at
			FROM operational_solution_runs
			WHERE solution_kind = $1
			ORDER BY created_at DESC
			LIMIT $2`, strings.TrimSpace(kind), limit)
	} else {
		rows, err = platformdb.Scoped(s.Pool).Query(ctx, `
			SELECT id, solution_kind, data_origin, corridor, summary, details, geojson, alerts_emitted, model_sha256, receipt_sha256, created_by, created_at
			FROM operational_solution_runs
			ORDER BY created_at DESC
			LIMIT $1`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SolutionRun{}
	for rows.Next() {
		var run SolutionRun
		var sumRaw, detRaw, geoRaw []byte
		if err := rows.Scan(
			&run.ID, &run.SolutionKind, &run.DataOrigin, &run.Corridor, &sumRaw, &detRaw, &geoRaw,
			&run.AlertsEmitted, &run.ModelSHA256, &run.ReceiptSHA256, &run.CreatedBy, &run.CreatedAt,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(sumRaw, &run.Summary)
		_ = json.Unmarshal(detRaw, &run.Details)
		run.GeoJSON = geoRaw
		out = append(out, run)
	}
	return out, rows.Err()
}

func (s *Service) RecordRoadVerdict(ctx context.Context, in RecordRoadVerdictInput) (RoadVerdict, error) {
	if err := requirePublic(ctx); err != nil {
		return RoadVerdict{}, err
	}
	corridor := strings.TrimSpace(in.Corridor)
	if corridor == "" {
		corridor = "riyadh"
	}
	segID := strings.TrimSpace(in.SegmentID)
	if segID == "" {
		return RoadVerdict{}, apperr.Validation("segmentId required")
	}
	switch in.Verdict {
	case "pending_field_inspection", "under_inspection", "confirmed_closed", "cleared_reopened":
	default:
		return RoadVerdict{}, apperr.Validation("invalid field inspector verdict")
	}
	p, _, _ := access.From(ctx)
	actor := p.ID
	if actor == "" {
		actor = "operator:field"
	}
	id := ids.New("rdv")
	now := time.Now().UTC()
	notes := strings.TrimSpace(in.Notes)
	_, err := platformdb.Scoped(s.Pool).Exec(ctx, `
		INSERT INTO road_inspector_verdicts(id, corridor, segment_id, verdict, notes, inspector_id, recorded_at)
		VALUES($1,$2,$3,$4,$5,$6,$7)`,
		id, corridor, segID, in.Verdict, notes, actor, now,
	)
	if err != nil {
		return RoadVerdict{}, err
	}
	return RoadVerdict{
		ID:          id,
		Corridor:    corridor,
		SegmentID:   segID,
		Verdict:     in.Verdict,
		Notes:       notes,
		InspectorID: actor,
		RecordedAt:  now,
	}, nil
}

func (s *Service) LatestRoadVerdicts(ctx context.Context, corridor string) map[string]RoadVerdict {
	out := map[string]RoadVerdict{}
	if s == nil || s.Pool == nil {
		return out
	}
	rows, err := platformdb.Scoped(s.Pool).Query(ctx, `
		SELECT DISTINCT ON (segment_id) id, corridor, segment_id, verdict, notes, inspector_id, recorded_at
		FROM road_inspector_verdicts
		WHERE corridor = $1
		ORDER BY segment_id, recorded_at DESC`, corridor)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var v RoadVerdict
		if rows.Scan(&v.ID, &v.Corridor, &v.SegmentID, &v.Verdict, &v.Notes, &v.InspectorID, &v.RecordedAt) == nil {
			out[v.SegmentID] = v
		}
	}
	return out
}

func (s *Service) overlayRoadVerdicts(ctx context.Context, run *SolutionRun) {
	if run == nil || run.Details == nil {
		return
	}
	verdicts := s.LatestRoadVerdicts(ctx, run.Corridor)
	if len(verdicts) == 0 {
		return
	}
	if segs, ok := run.Details["segments"].([]any); ok {
		for _, raw := range segs {
			if m, ok := raw.(map[string]any); ok {
				if sid, ok := m["segmentId"].(string); ok {
					if v, found := verdicts[sid]; found {
						m["fieldInspectorVerdict"] = v.Verdict
						m["fieldInspectorNotes"] = v.Notes
						m["fieldInspectorBy"] = v.InspectorID
						m["fieldInspectorAt"] = v.RecordedAt
					}
				}
			}
		}
	}
	if len(run.GeoJSON) > 0 {
		var fc map[string]any
		if json.Unmarshal(run.GeoJSON, &fc) == nil {
			if feats, ok := fc["features"].([]any); ok {
				for _, f := range feats {
					fm, ok := f.(map[string]any)
					if !ok {
						continue
					}
					fid, _ := fm["id"].(string)
					if v, found := verdicts[fid]; found {
						if props, ok := fm["properties"].(map[string]any); ok {
							props["fieldInspectorVerdict"] = v.Verdict
							props["fieldInspectorNotes"] = v.Notes
						}
					}
				}
				if updated, err := json.Marshal(fc); err == nil {
					run.GeoJSON = updated
				}
			}
		}
	}
}

func (s *Service) RunRoadTriage(ctx context.Context, req RoadTriageRequest) (SolutionRun, error) {
	if err := requirePublic(ctx); err != nil {
		return SolutionRun{}, err
	}
	corridor := strings.TrimSpace(req.Corridor)
	if corridor == "" {
		corridor = "riyadh"
	}
	procID := ids.New("proc")
	s.emitProcess(ctx, events.TopicProcessProgress, procID, "Road-Closure Verification ("+corridor+")", "Intersecting flood/radar footprints & ranking VoI", 30, nil, "")

	var pyOut struct {
		DataOrigin      string           `json:"dataOrigin"`
		Corridor        string           `json:"corridor"`
		ModelSHA256     string           `json:"modelSha256"`
		ReceiptSHA256   string           `json:"receiptSha256"`
		Summary         map[string]any   `json:"summary"`
		Segments        []map[string]any `json:"segments"`
		LineageDedup    map[string]any   `json:"lineageDedup"`
		RecoveryQueue   []map[string]any `json:"recoveryQueue"`
		GeoJSON         json.RawMessage  `json:"geojson"`
		AlertFootprints []AlertFootprint `json:"alertFootprints"`
	}
	if err := s.runPython(ctx, "road_triage", map[string]any{"corridor": corridor}, &pyOut); err != nil {
		s.emitProcess(ctx, events.TopicProcessFailed, procID, "Road-Closure Verification", "Failed", 0, nil, err.Error())
		return SolutionRun{}, err
	}
	verdicts := s.LatestRoadVerdicts(ctx, pyOut.Corridor)
	for _, seg := range pyOut.Segments {
		if sid, ok := seg["segmentId"].(string); ok {
			if v, found := verdicts[sid]; found {
				seg["fieldInspectorVerdict"] = v.Verdict
				seg["fieldInspectorNotes"] = v.Notes
				seg["fieldInspectorBy"] = v.InspectorID
				seg["fieldInspectorAt"] = v.RecordedAt
			}
		}
	}
	details := map[string]any{
		"segments":      pyOut.Segments,
		"lineageDedup":  pyOut.LineageDedup,
		"recoveryQueue": pyOut.RecoveryQueue,
	}
	alertsEmitted := s.publishAreaAlerts(ctx, procID, "operational:road-triage", pyOut.AlertFootprints)
	run, err := s.persistRun(ctx, "road_triage", pyOut.DataOrigin, pyOut.Corridor, pyOut.Summary, details, pyOut.GeoJSON, alertsEmitted, pyOut.ModelSHA256, pyOut.ReceiptSHA256)
	if err != nil {
		return SolutionRun{}, err
	}
	s.overlayRoadVerdicts(ctx, &run)
	findings := len(pyOut.Segments)
	s.emitProcess(ctx, events.TopicProcessCompleted, procID, "Road-Closure Verification ("+corridor+")", "Completed", 100, &findings, "")
	return run, nil
}

func (s *Service) RunMaritimeMDA(ctx context.Context, req MaritimeMDARequest) (SolutionRun, error) {
	if err := requirePublic(ctx); err != nil {
		return SolutionRun{}, err
	}
	corridor := strings.TrimSpace(req.Corridor)
	if corridor == "" {
		corridor = "jubail"
	}
	procID := ids.New("proc")
	s.emitProcess(ctx, events.TopicProcessProgress, procID, "Maritime SAR+AIS MDA ("+corridor+")", "Checking AIS coverage ledger & GEBCO_2026 bathymetry", 30, nil, "")

	coverageState := "complete"
	if req.SimulateAISGap {
		coverageState = "absent"
	} else {
		_ = s.ensureDefaultWatchboxes(ctx)
		wbID := strings.TrimSpace(req.WatchboxID)
		if wbID == "" {
			if corridor == "jeddah" || corridor == "jazan" {
				wbID = "wb_jeddah_redsea"
			} else {
				wbID = "wb_jubail_corridor"
			}
		}
		if st, _, err := s.CheckCoverageAtPass(ctx, wbID, time.Now().UTC()); err == nil && st != "" {
			coverageState = st
		}
	}

	// Query prior SAR detections within 75m from PostGIS for multi-pass persistence
	priorHits := map[string]int{}
	if rows, err := platformdb.Scoped(s.Pool).Query(ctx, `
		SELECT detection_key, count(*)::int
		FROM maritime_sar_detections
		WHERE observed_at >= now() - interval '60 days'
		GROUP BY detection_key`); err == nil {
		for rows.Next() {
			var k string
			var cnt int
			if rows.Scan(&k, &cnt) == nil {
				priorHits[k] = cnt
			}
		}
		rows.Close()
	}

	liveAIS := s.recentVesselContacts(ctx, 60)

	var pyOut struct {
		DataOrigin          string           `json:"dataOrigin"`
		Corridor            string           `json:"corridor"`
		ReceiptSHA256       string           `json:"receiptSha256"`
		Summary             map[string]any   `json:"summary"`
		Fusion              map[string]any   `json:"fusion"`
		STSCandidates       []map[string]any `json:"stsCandidates"`
		PortContinuity      map[string]any   `json:"portContinuity"`
		DetectionsToPersist []struct {
			DetectionKey    string  `json:"detectionKey"`
			Lat             float64 `json:"lat"`
			Lon             float64 `json:"lon"`
			Classification  string  `json:"classification"`
			LengthM         float64 `json:"lengthM"`
			GebcoElevationM float64 `json:"gebcoElevationM"`
		} `json:"detectionsToPersist"`
		GeoJSON         json.RawMessage  `json:"geojson"`
		AlertFootprints []AlertFootprint `json:"alertFootprints"`
	}
	if err := s.runPython(ctx, "maritime_mda", map[string]any{
		"corridor":         corridor,
		"aisCoverageState": coverageState,
		"priorPassHits":    priorHits,
		"liveAisContacts":  liveAIS,
	}, &pyOut); err != nil {
		s.emitProcess(ctx, events.TopicProcessFailed, procID, "Maritime SAR+AIS MDA", "Failed", 0, nil, err.Error())
		return SolutionRun{}, err
	}

	details := map[string]any{
		"fusion":         pyOut.Fusion,
		"stsCandidates":  pyOut.STSCandidates,
		"portContinuity": pyOut.PortContinuity,
	}
	alertsEmitted := s.publishAreaAlerts(ctx, procID, "operational:maritime-mda", pyOut.AlertFootprints)
	run, err := s.persistRun(ctx, "maritime_mda", pyOut.DataOrigin, pyOut.Corridor, pyOut.Summary, details, pyOut.GeoJSON, alertsEmitted, "", pyOut.ReceiptSHA256)
	if err != nil {
		return SolutionRun{}, err
	}
	now := time.Now().UTC()
	for _, det := range pyOut.DetectionsToPersist {
		_, _ = platformdb.Scoped(s.Pool).Exec(ctx, `
			INSERT INTO maritime_sar_detections(id, run_id, detection_key, observed_at, classification, length_m, gebco_elevation_m, geom)
			VALUES($1,$2,$3,$4,$5,$6,$7,ST_SetSRID(ST_MakePoint($8,$9),4326))`,
			ids.New("sardet"), run.ID, det.DetectionKey, now, det.Classification, det.LengthM, det.GebcoElevationM, det.Lon, det.Lat,
		)
	}
	findings := len(pyOut.DetectionsToPersist)
	s.emitProcess(ctx, events.TopicProcessCompleted, procID, "Maritime SAR+AIS MDA ("+corridor+")", "Completed", 100, &findings, "")
	return run, nil
}

func (s *Service) RunOilSlick(ctx context.Context, req OilSlickRequest) (SolutionRun, error) {
	if err := requirePublic(ctx); err != nil {
		return SolutionRun{}, err
	}
	corridor := strings.TrimSpace(req.Corridor)
	if corridor == "" {
		corridor = "jubail"
	}
	procID := ids.New("proc")
	s.emitProcess(ctx, events.TopicProcessProgress, procID, "Desalination Oil-Slick Early Warning ("+corridor+")", "Checking METAR wind gate & 48h Lagrangian drift", 35, nil, "")

	slickLat, slickLon := corridorDefaultSlickCoords(corridor)
	payload := map[string]any{"corridor": corridor}
	if req.SlickLat != nil {
		slickLat = *req.SlickLat
		payload["slickLat"] = slickLat
	}
	if req.SlickLon != nil {
		slickLon = *req.SlickLon
		payload["slickLon"] = slickLon
	}
	if req.CurrentSpeedMps != nil {
		payload["currentSpeedMps"] = *req.CurrentSpeedMps
	}
	if req.CurrentToDeg != nil {
		payload["currentToDeg"] = *req.CurrentToDeg
	}
	if req.FAIAlgalScore != nil {
		payload["faiAlgalScore"] = *req.FAIAlgalScore
	}
	if req.WindSpeedMps != nil {
		payload["windSpeedMps"] = *req.WindSpeedMps
		payload["windSource"] = "operator_override"
		if req.WindFromDeg != nil {
			payload["windFromDeg"] = *req.WindFromDeg
		}
	} else {
		// Query spatially nearest live coastal METAR station within 250 km
		if spd, dir, station, ok := s.nearestCoastalMETAR(ctx, slickLat, slickLon); ok {
			payload["windSpeedMps"] = spd
			payload["windFromDeg"] = dir
			payload["windSource"] = "live_metar:" + station
		}
	}
	if liveUpwind := s.recentVesselContacts(ctx, 10); len(liveUpwind) > 0 {
		payload["liveUpwindVessels"] = liveUpwind
	}

	var pyOut struct {
		DataOrigin       string           `json:"dataOrigin"`
		Corridor         string           `json:"corridor"`
		ReceiptSHA256    string           `json:"receiptSha256"`
		Summary          map[string]any   `json:"summary"`
		Drift            map[string]any   `json:"drift"`
		Impacts          []map[string]any `json:"impacts"`
		UpwindCandidates []map[string]any `json:"upwindCandidates"`
		GeoJSON          json.RawMessage  `json:"geojson"`
		AlertFootprints  []AlertFootprint `json:"alertFootprints"`
	}
	if err := s.runPython(ctx, "oil_slick", payload, &pyOut); err != nil {
		s.emitProcess(ctx, events.TopicProcessFailed, procID, "Oil-Slick Early Warning", "Failed", 0, nil, err.Error())
		return SolutionRun{}, err
	}
	details := map[string]any{
		"drift":            pyOut.Drift,
		"impacts":          pyOut.Impacts,
		"upwindCandidates": pyOut.UpwindCandidates,
	}
	alertsEmitted := s.publishAreaAlerts(ctx, procID, "operational:oil-slick", pyOut.AlertFootprints)
	run, err := s.persistRun(ctx, "oil_slick", pyOut.DataOrigin, pyOut.Corridor, pyOut.Summary, details, pyOut.GeoJSON, alertsEmitted, "", pyOut.ReceiptSHA256)
	if err != nil {
		return SolutionRun{}, err
	}
	findings := len(pyOut.Impacts)
	s.emitProcess(ctx, events.TopicProcessCompleted, procID, "Desalination Oil-Slick Early Warning ("+corridor+")", "Completed", 100, &findings, "")
	return run, nil
}

func corridorDefaultSlickCoords(corridor string) (float64, float64) {
	switch strings.ToLower(corridor) {
	case "jeddah":
		return 21.745, 38.985
	case "yanbu":
		return 24.045, 38.120
	case "jazan":
		return 16.970, 42.410
	default:
		return 26.985, 49.845
	}
}

func (s *Service) nearestCoastalMETAR(ctx context.Context, lat, lon float64) (float64, float64, string, bool) {
	var raw []byte
	var key string
	err := platformdb.Scoped(s.Pool).QueryRow(ctx, `
		SELECT r.record_key, e.document
		FROM public_context_heads r
		JOIN public_evidence e ON (e.id, e.scope_id) = (r.evidence_id, r.scope_id)
		WHERE r.kind = 'WEATHER'
		  AND ST_DWithin(r.position::geography, ST_SetSRID(ST_MakePoint($1,$2),4326)::geography, 250000)
		ORDER BY r.position <-> ST_SetSRID(ST_MakePoint($1,$2),4326), r.valid_from DESC
		LIMIT 1`, lon, lat).Scan(&key, &raw)
	if err != nil {
		return 0, 0, "", false
	}
	var ev publicingest.Evidence
	if json.Unmarshal(raw, &ev) != nil || ev.Context == nil || ev.Context.Weather == nil || ev.Context.Weather.WindSpeedMPS == nil {
		return 0, 0, "", false
	}
	dir := 315.0
	if ev.Context.Weather.WindDirectionDegrees != nil {
		dir = float64(*ev.Context.Weather.WindDirectionDegrees)
	}
	return *ev.Context.Weather.WindSpeedMPS, dir, key, true
}

func (s *Service) recentVesselContacts(ctx context.Context, limit int) []map[string]any {
	out := []map[string]any{}
	if s == nil || s.Pool == nil {
		return out
	}
	rows, err := platformdb.Scoped(s.Pool).Query(ctx, `
		SELECT identity_claim, document
		FROM external_track_segments
		WHERE kind = 'vessel' AND last_seen_at >= now() - interval '24 hours'
		ORDER BY last_seen_at DESC
		LIMIT $1`, limit)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var mmsi string
		var docRaw []byte
		if rows.Scan(&mmsi, &docRaw) != nil {
			continue
		}
		var obs publicingest.MovingObservation
		if json.Unmarshal(docRaw, &obs) != nil {
			continue
		}
		spd := 0.0
		if obs.SpeedMPS != nil {
			spd = *obs.SpeedMPS
		}
		cog := 0.0
		if obs.Course != nil {
			cog = *obs.Course
		}
		out = append(out, map[string]any{
			"mmsi":      mmsi,
			"lat":       obs.Position.Lat,
			"lon":       obs.Position.Lng,
			"speedMps":  spd,
			"courseDeg": cog,
		})
	}
	return out
}

func (s *Service) recentAircraftIntegrity(ctx context.Context, windowMinutes int) []map[string]any {
	out := []map[string]any{}
	if s == nil || s.Pool == nil {
		return out
	}
	if windowMinutes <= 0 {
		windowMinutes = 15
	}
	rows, err := platformdb.Scoped(s.Pool).Query(ctx, `
		SELECT document
		FROM external_track_segments
		WHERE kind = 'aircraft' AND last_seen_at >= now() - make_interval(mins => $1)
		ORDER BY last_seen_at DESC
		LIMIT 200`, windowMinutes)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var docRaw []byte
		if rows.Scan(&docRaw) != nil {
			continue
		}
		var obs publicingest.MovingObservation
		if json.Unmarshal(docRaw, &obs) != nil {
			continue
		}
		altM := 9000.0
		if obs.Claims != nil {
			if v, ok := obs.Claims["altitudeMetres"].(float64); ok && v > 0 {
				altM = v
			}
		}
		rec := map[string]any{
			"lat":   obs.Position.Lat,
			"lon":   obs.Position.Lng,
			"alt_m": altM,
		}
		if obs.Quality != nil {
			if v, ok := obs.Quality["nacP"]; ok {
				rec["nacP"] = v
			}
			if v, ok := obs.Quality["nic"]; ok {
				rec["nic"] = v
			}
			if v, ok := obs.Quality["baroGeomAltitudeDeltaMetres"]; ok {
				rec["baroGeomAltitudeDeltaMetres"] = v
			}
		}
		out = append(out, rec)
	}
	return out
}

func (s *Service) recentVesselTrackPoints(ctx context.Context, windowMinutes int) []map[string]any {
	out := []map[string]any{}
	if s == nil || s.Pool == nil {
		return out
	}
	if windowMinutes <= 0 {
		windowMinutes = 60
	}
	rows, err := platformdb.Scoped(s.Pool).Query(ctx, `
		SELECT a.document
		FROM external_track_associations a
		JOIN external_track_segments s ON s.track_id = a.track_id AND s.scope_id = a.scope_id
		WHERE s.kind = 'vessel' AND a.observed_at >= now() - make_interval(mins => $1)
		ORDER BY a.observed_at ASC
		LIMIT 200`, windowMinutes)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var docRaw []byte
		if rows.Scan(&docRaw) != nil {
			continue
		}
		var assoc struct {
			Reported publicingest.MovingObservation `json:"reported"`
		}
		if json.Unmarshal(docRaw, &assoc) != nil || assoc.Reported.IdentityClaim == "" {
			continue
		}
		out = append(out, map[string]any{
			"mmsi": assoc.Reported.IdentityClaim,
			"t":    float64(assoc.Reported.ObservedAt.Unix()),
			"lat":  assoc.Reported.Position.Lat,
			"lon":  assoc.Reported.Position.Lng,
		})
	}
	return out
}

func (s *Service) RunDesertMobility(ctx context.Context, req DesertMobilityRequest) (SolutionRun, error) {
	if err := requirePublic(ctx); err != nil {
		return SolutionRun{}, err
	}
	corridor := strings.TrimSpace(req.Corridor)
	if corridor == "" {
		corridor = "nafud_qassim"
	}
	procID := ids.New("proc")
	s.emitProcess(ctx, events.TopicProcessProgress, procID, "Desert Track Mobility & Water Verification", "Running 3-pass NISAR CCD & OmniCloudMask MNDWI/RBR", 35, nil, "")

	var pyOut struct {
		DataOrigin      string           `json:"dataOrigin"`
		Corridor        string           `json:"corridor"`
		ModelSHA256     string           `json:"modelSha256"`
		ReceiptSHA256   string           `json:"receiptSha256"`
		Summary         map[string]any   `json:"summary"`
		Tracks          []map[string]any `json:"tracks"`
		WaterPools      []map[string]any `json:"waterPools"`
		GeoJSON         json.RawMessage  `json:"geojson"`
		AlertFootprints []AlertFootprint `json:"alertFootprints"`
	}
	payload := map[string]any{"corridor": corridor}
	if req.DustVisibilityKm != nil {
		payload["dustVisibilityKm"] = *req.DustVisibilityKm
	}
	if req.WetnessMultiplier != nil {
		payload["wetnessMultiplier"] = *req.WetnessMultiplier
	}
	if err := s.runPython(ctx, "desert_mobility", payload, &pyOut); err != nil {
		s.emitProcess(ctx, events.TopicProcessFailed, procID, "Desert Track Mobility", "Failed", 0, nil, err.Error())
		return SolutionRun{}, err
	}
	details := map[string]any{
		"tracks":     pyOut.Tracks,
		"waterPools": pyOut.WaterPools,
	}
	alertsEmitted := s.publishAreaAlerts(ctx, procID, "operational:desert-mobility", pyOut.AlertFootprints)
	run, err := s.persistRun(ctx, "desert_mobility", pyOut.DataOrigin, pyOut.Corridor, pyOut.Summary, details, pyOut.GeoJSON, alertsEmitted, pyOut.ModelSHA256, pyOut.ReceiptSHA256)
	if err != nil {
		return SolutionRun{}, err
	}
	findings := len(pyOut.Tracks) + len(pyOut.WaterPools)
	s.emitProcess(ctx, events.TopicProcessCompleted, procID, "Desert Track Mobility & Water Verification", "Completed", 100, &findings, "")
	return run, nil
}

func (s *Service) RunGNSSEW(ctx context.Context, req GNSSEWRequest) (SolutionRun, error) {
	if err := requirePublic(ctx); err != nil {
		return SolutionRun{}, err
	}
	procID := ids.New("proc")
	s.emitProcess(ctx, events.TopicProcessProgress, procID, "Cross-Domain Air/Sea GNSS Degradation Fusion", "Fusing ADS-B NACp/NIC, AIS kinematics & SAR ghosts", 35, nil, "")

	// Gather any recent SAR ghost_or_spoofed_ais detections from PostGIS
	liveSarGhosts := []map[string]any{}
	if rows, err := platformdb.Scoped(s.Pool).Query(ctx, `
		SELECT detection_key, ST_Y(geom), ST_X(geom)
		FROM maritime_sar_detections
		WHERE classification = 'ghost_or_spoofed_ais' AND observed_at >= now() - interval '24 hours'
		LIMIT 50`); err == nil {
		for rows.Next() {
			var k string
			var lat, lon float64
			if rows.Scan(&k, &lat, &lon) == nil {
				liveSarGhosts = append(liveSarGhosts, map[string]any{"mmsi": k, "lat": lat, "lon": lon})
			}
		}
		rows.Close()
	}

	winMins := req.WindowMinutes
	if winMins <= 0 {
		winMins = 15
	}
	liveAir := s.recentAircraftIntegrity(ctx, winMins)
	liveVesselPts := s.recentVesselTrackPoints(ctx, winMins)

	var pyOut struct {
		DataOrigin        string `json:"dataOrigin"`
		Corridor          string `json:"corridor"`
		ReceiptSHA256     string `json:"receiptSha256"`
		Summary           map[string]any `json:"summary"`
		Cells             []struct {
			CellKey          string          `json:"cellKey"`
			CenterLat        float64         `json:"centerLat"`
			CenterLng        float64         `json:"centerLng"`
			AirTotalCount    int             `json:"airTotalCount"`
			AirDegradedCount int             `json:"airDegradedCount"`
			SeaSpoofCount    int             `json:"seaSpoofCount"`
			SarGhostCount    int             `json:"sarGhostCount"`
			Classification   string          `json:"classification"`
			Geometry         json.RawMessage `json:"geometry"`
			Limitations      []string        `json:"limitations"`
		} `json:"cells"`
		EmitterEstimate   map[string]any   `json:"emitterEstimate"`
		AISSpoofAnomalies []map[string]any `json:"aisSpoofAnomalies"`
		GeoJSON           json.RawMessage  `json:"geojson"`
		AlertFootprints   []AlertFootprint `json:"alertFootprints"`
	}
	if err := s.runPython(ctx, "gnss_ew", map[string]any{
		"windowMinutes":    winMins,
		"liveAirReports":   liveAir,
		"liveVesselPoints": liveVesselPts,
		"liveSarGhosts":    liveSarGhosts,
	}, &pyOut); err != nil {
		s.emitProcess(ctx, events.TopicProcessFailed, procID, "Cross-Domain GNSS Fusion", "Failed", 0, nil, err.Error())
		return SolutionRun{}, err
	}

	now := time.Now().UTC()
	winFrom := now.Add(-time.Duration(winMins) * time.Minute)
	for _, c := range pyOut.Cells {
		doc, _ := json.Marshal(map[string]any{"limitations": c.Limitations, "emitterEstimate": pyOut.EmitterEstimate})
		_, _ = platformdb.Scoped(s.Pool).Exec(ctx, `
			INSERT INTO gnss_degradation_cells(id, cell_key, window_from, window_to, air_degraded_count, air_total_count, sea_spoof_count, sar_ghost_count, classification, geometry, document)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,ST_SetSRID(ST_GeomFromGeoJSON($10),4326),$11)`,
			ids.New("gnss"), c.CellKey, winFrom, now, c.AirDegradedCount, c.AirTotalCount, c.SeaSpoofCount, c.SarGhostCount, c.Classification, string(c.Geometry), doc,
		)
	}

	details := map[string]any{
		"cells":             pyOut.Cells,
		"emitterEstimate":   pyOut.EmitterEstimate,
		"aisSpoofAnomalies": pyOut.AISSpoofAnomalies,
	}
	alertsEmitted := s.publishAreaAlerts(ctx, procID, "operational:gnss-ew", pyOut.AlertFootprints)
	run, err := s.persistRun(ctx, "gnss_ew", pyOut.DataOrigin, pyOut.Corridor, pyOut.Summary, details, pyOut.GeoJSON, alertsEmitted, "", pyOut.ReceiptSHA256)
	if err != nil {
		return SolutionRun{}, err
	}
	findings := len(pyOut.Cells)
	s.emitProcess(ctx, events.TopicProcessCompleted, procID, "Cross-Domain Air/Sea GNSS Degradation Fusion", "Completed", 100, &findings, "")
	return run, nil
}

func (s *Service) ListGNSSCells(ctx context.Context) ([]map[string]any, error) {
	if err := requirePublic(ctx); err != nil {
		return nil, err
	}
	rows, err := platformdb.Scoped(s.Pool).Query(ctx, `
		SELECT DISTINCT ON (cell_key)
		       id, cell_key, window_from, window_to, air_degraded_count, air_total_count,
		       sea_spoof_count, sar_ghost_count, classification, ST_AsGeoJSON(geometry), document
		FROM gnss_degradation_cells
		ORDER BY cell_key, window_to DESC
		LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, key, cls, geomStr string
		var from, to time.Time
		var airDeg, airTot, seaSpoof, sarGhost int
		var docRaw []byte
		if err := rows.Scan(&id, &key, &from, &to, &airDeg, &airTot, &seaSpoof, &sarGhost, &cls, &geomStr, &docRaw); err != nil {
			return nil, err
		}
		var doc map[string]any
		_ = json.Unmarshal(docRaw, &doc)
		out = append(out, map[string]any{
			"id":               id,
			"cellKey":          key,
			"windowFrom":       from,
			"windowTo":         to,
			"airDegradedCount": airDeg,
			"airTotalCount":    airTot,
			"seaSpoofCount":    seaSpoof,
			"sarGhostCount":    sarGhost,
			"classification":   cls,
			"geometry":         json.RawMessage(geomStr),
			"document":         doc,
		})
	}
	return out, rows.Err()
}

func (s *Service) RunTipAndCue(ctx context.Context) (map[string]any, error) {
	if err := requirePublic(ctx); err != nil {
		return nil, err
	}
	var pyOut map[string]any
	if err := s.runPython(ctx, "tip_and_cue", map[string]any{}, &pyOut); err != nil {
		return nil, err
	}
	return pyOut, nil
}

func (s *Service) Summary(ctx context.Context) (map[string]any, error) {
	if err := requirePublic(ctx); err != nil {
		return nil, err
	}
	kinds := []string{"road_triage", "maritime_mda", "oil_slick", "desert_mobility", "gnss_ew"}
	latest := map[string]*SolutionRun{}
	for _, k := range kinds {
		run, err := s.GetLatestRun(ctx, k)
		if err == nil && run != nil {
			latest[k] = run
		}
	}
	var geofenceCount int
	if s.Geofences != nil {
		if _, total, err := s.Geofences.List(access.Projection(ctx), 1, 0); err == nil {
			geofenceCount = total
		}
	}
	var alertCount int
	if s.Alerts != nil {
		if _, total, err := s.Alerts.List(access.Projection(ctx), alerts.ListFilter{}, 1, 0); err == nil {
			alertCount = total
		}
	}
	return map[string]any{
		"latestRuns":              latest,
		"protectionGeofenceCount": geofenceCount,
		"activeAlertCount":        alertCount,
		"runnerReady":             s.RunnerPy != "",
	}, nil
}

// ReconcileGNSSEWIfActive runs a 15-minute background GNSS EW fusion pass when
// recent maritime SAR ghost or aircraft integrity records exist in the scope.
func (s *Service) ReconcileGNSSEWIfActive(ctx context.Context) {
	if s == nil || s.Pool == nil || s.RunnerPy == "" {
		return
	}
	var cnt int
	err := platformdb.Scoped(s.Pool).QueryRow(ctx, `SELECT count(*) FROM maritime_sar_detections WHERE observed_at >= now() - interval '6 hours'`).Scan(&cnt)
	if err != nil || cnt == 0 {
		return
	}
	_, _ = s.RunGNSSEW(ctx, GNSSEWRequest{WindowMinutes: 15})
}
