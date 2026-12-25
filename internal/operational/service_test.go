package operational

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/arearule"
	"github.com/SalehAlobaylan/c4isr-systems/internal/events"
)

type fakeOverlapQuerier struct {
	zones []arearule.Geofence
}

func (f fakeOverlapQuerier) IntersectingArea(_ context.Context, _ arearule.Overlap) ([]arearule.Geofence, error) {
	return f.zones, nil
}

func TestOperationalRunnerEndToEndAndArearuleBridge(t *testing.T) {
	bus := events.NewDispatcher(nil)
	var overlapped []events.AreaGeofenceOverlapped
	bus.Subscribe(events.TopicAreaGeofenceOverlapped, func(_ context.Context, ev events.Event) {
		if o, ok := ev.(events.AreaGeofenceOverlapped); ok {
			overlapped = append(overlapped, o)
		}
	})
	_ = arearule.NewService(fakeOverlapQuerier{
		zones: []arearule.Geofence{{
			ID:       "geo_jubail_intake",
			Name:     "Jubail SWCC Desalination Intake Protection Zone",
			Type:     "protected",
			Severity: "critical",
			Metadata: map[string]any{"overlapM2": 1250000.0},
		}},
	}, bus)

	svc := NewService(nil, bus, nil, nil, nil)
	if svc.RunnerPy == "" {
		t.Fatalf("expected operational_runner.py to be discovered")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var out struct {
		SolutionKind    string           `json:"solutionKind"`
		Summary         map[string]any   `json:"summary"`
		AlertFootprints []AlertFootprint `json:"alertFootprints"`
		GeoJSON         json.RawMessage  `json:"geojson"`
	}
	if err := svc.runPython(ctx, "oil_slick", map[string]any{"corridor": "jubail"}, &out); err != nil {
		t.Fatalf("runPython oil_slick failed: %v", err)
	}
	if out.SolutionKind != "oil_slick" || len(out.AlertFootprints) == 0 {
		t.Fatalf("expected oil_slick output with alert footprints, got %+v", out)
	}
	emitted := svc.publishAreaAlerts(ctx, "oprun_test", "operational:oil-slick", out.AlertFootprints)
	if emitted != 1 {
		t.Fatalf("expected 1 emitted area observation, got %d", emitted)
	}
	if len(overlapped) != 1 || overlapped[0].AreaKind != "oil_slick" || overlapped[0].GeofenceID != "geo_jubail_intake" {
		t.Fatalf("expected AreaGeofenceOverlapped event for oil_slick, got %+v", overlapped)
	}
}

func TestOperationalRunnerCorridorsAndFocusFields(t *testing.T) {
	svc := NewService(nil, events.NewDispatcher(nil), nil, nil, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// 1. Desert corridors produce distinct titles and bounds
	var dNafud, dTuwaiq, dRub struct {
		Summary map[string]any `json:"summary"`
	}
	if err := svc.runPython(ctx, "desert_mobility", map[string]any{"corridor": "nafud_qassim"}, &dNafud); err != nil {
		t.Fatalf("nafud_qassim failed: %v", err)
	}
	if err := svc.runPython(ctx, "desert_mobility", map[string]any{"corridor": "tuwaiq_hanifah", "dustVisibilityKm": 1.2}, &dTuwaiq); err != nil {
		t.Fatalf("tuwaiq_hanifah failed: %v", err)
	}
	if err := svc.runPython(ctx, "desert_mobility", map[string]any{"corridor": "rub_al_khali"}, &dRub); err != nil {
		t.Fatalf("rub_al_khali failed: %v", err)
	}
	if dNafud.Summary["corridorTitle"] == dTuwaiq.Summary["corridorTitle"] || dTuwaiq.Summary["corridorTitle"] == dRub.Summary["corridorTitle"] {
		t.Fatalf("expected 3 distinct desert corridor titles, got %v / %v / %v", dNafud.Summary["corridorTitle"], dTuwaiq.Summary["corridorTitle"], dRub.Summary["corridorTitle"])
	}

	// 2. Oil slick custom origin updates dynamic bounds
	var slick struct {
		Summary map[string]any `json:"summary"`
	}
	if err := svc.runPython(ctx, "oil_slick", map[string]any{"corridor": "jeddah", "slickLat": 21.62, "slickLon": 38.88, "windSpeedMps": 6.5, "windFromDeg": 295.0}, &slick); err != nil {
		t.Fatalf("oil_slick custom origin failed: %v", err)
	}
	if slick.Summary["slickLat"] != 21.62 || slick.Summary["slickLon"] != 38.88 {
		t.Fatalf("expected custom slick coords 21.62, 38.88, got %v, %v", slick.Summary["slickLat"], slick.Summary["slickLon"])
	}

	// 3. Maritime MDA matched contacts and STS candidates include lat/lon for map focus
	var mda struct {
		Fusion struct {
			Matched []map[string]any `json:"matched"`
		} `json:"fusion"`
		STSCandidates []map[string]any `json:"stsCandidates"`
	}
	if err := svc.runPython(ctx, "maritime_mda", map[string]any{"corridor": "jubail", "aisCoverageState": "complete"}, &mda); err != nil {
		t.Fatalf("maritime_mda failed: %v", err)
	}
	if len(mda.Fusion.Matched) == 0 || mda.Fusion.Matched[0]["lat"] == nil || mda.Fusion.Matched[0]["lon"] == nil {
		t.Fatalf("expected lat/lon on matched maritime contacts, got %+v", mda.Fusion.Matched)
	}
	if len(mda.STSCandidates) == 0 || mda.STSCandidates[0]["lat"] == nil || mda.STSCandidates[0]["lon"] == nil {
		t.Fatalf("expected lat/lon on STS candidates, got %+v", mda.STSCandidates)
	}
}
