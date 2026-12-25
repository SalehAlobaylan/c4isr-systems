package arearule

import (
	"context"
	"testing"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/events"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/geo"
)

type stubOverlapQuerier struct {
	zones []Geofence
}

func (s stubOverlapQuerier) IntersectingArea(_ context.Context, _ Overlap) ([]Geofence, error) {
	return s.zones, nil
}

func TestAllowedAreaKindsPreventsCrossDomainNoise(t *testing.T) {
	bus := events.NewDispatcher(nil)
	var fired []events.AreaGeofenceOverlapped
	bus.Subscribe(events.TopicAreaGeofenceOverlapped, func(_ context.Context, ev events.Event) {
		if o, ok := ev.(events.AreaGeofenceOverlapped); ok {
			fired = append(fired, o)
		}
	})

	_ = NewService(stubOverlapQuerier{
		zones: []Geofence{
			{
				ID:       "geo_gnss",
				Name:     "Arabian Gulf & Red Sea Aviation/Maritime GNSS Corridor",
				Type:     "surveillance",
				Severity: "high",
				Metadata: map[string]any{"overlapM2": 500000.0, "allowedAreaKinds": []any{"gnss_degradation"}},
			},
			{
				ID:       "geo_port",
				Name:     "Jubail Commercial Port & Offshore Anchorage Watch",
				Type:     "surveillance",
				Severity: "high",
				Metadata: map[string]any{"overlapM2": 400000.0, "allowedAreaKinds": []any{"dark_maritime", "hazard"}},
			},
			{
				ID:       "geo_intake",
				Name:     "Jubail SWCC Desalination Intake Protection Zone",
				Type:     "protected",
				Severity: "critical",
				Metadata: map[string]any{"overlapM2": 300000.0, "allowedAreaKinds": []any{"oil_slick", "environmental", "hazard"}},
			},
			{
				ID:       "geo_custom",
				Name:     "Operator Custom Zone",
				Type:     "restricted",
				Severity: "medium",
				Metadata: map[string]any{"overlapM2": 100000.0},
			},
		},
	}, bus)

	now := time.Now().UTC()
	bus.Publish(context.Background(), events.ObservationReceived{
		At:            now,
		ObservationID: "oprun_oil_1:slick-jubail",
		SourceID:      "operational:oil-slick",
		Type:          "oil_slick",
		AreaKind:      "oil_slick",
		AreaGeoJSON:   `{"type":"Polygon","coordinates":[[[49.7,26.9],[49.8,26.9],[49.8,27.0],[49.7,27.0],[49.7,26.9]]]}`,
		AreaMeters2:   500000,
		AreaCenter:    geo.Point{Lat: 26.95, Lng: 49.75},
	})

	if len(fired) != 2 {
		t.Fatalf("expected 2 alerts (intake + uncategorized custom zone), got %d: %+v", len(fired), fired)
	}
	if fired[0].GeofenceID != "geo_intake" || fired[1].GeofenceID != "geo_custom" {
		t.Fatalf("unexpected geofences matched for oil_slick: %+v", fired)
	}
}
