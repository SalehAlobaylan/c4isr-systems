package publicingest

import (
	"testing"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/geo"
)

func TestAISKeyframeFilterTwoTierWatchbox(t *testing.T) {
	base := time.Date(2026, 12, 21, 6, 0, 0, 0, time.UTC)
	f := NewAISKeyframeFilter(AISWatchboxModeKeyframe)

	makeRec := func(sec int, sogKt, cog float64) Record {
		mps := sogKt * 1852.0 / 3600.0
		c := cog
		return Record{
			Moving: &MovingObservation{
				Kind:          "vessel",
				IdentityClaim: "403500100",
				ObservedAt:    base.Add(time.Duration(sec) * time.Second),
				Position:      geo.Point{Lat: 26.95, Lng: 49.75},
				SpeedMPS:      &mps,
				Course:        &c,
				Quality:       map[string]any{},
			},
		}
	}

	// Steady-state 10-second pings over 10 minutes: should retain ~1/6 (every 60s).
	retained := 0
	for sec := 0; sec < 600; sec += 10 {
		if f.ShouldRetain(makeRec(sec, 11.0, 145.0)) {
			retained++
		}
	}
	if retained != 10 {
		t.Fatalf("expected 10 steady keyframes over 600s, got %d", retained)
	}

	// Sudden speed drop > 1.5 kt (loiter onset) passes immediately at +10s.
	if !f.ShouldRetain(makeRec(550, 8.5, 145.0)) {
		t.Fatalf("expected immediate retention when |ΔSOG| > 1.5 kt")
	}

	// Sudden course change > 10° (across 359° -> 12°) passes immediately.
	if !f.ShouldRetain(makeRec(555, 8.5, 355.0)) {
		t.Fatalf("expected immediate retention when |ΔCOG| > 10°")
	}
	if !f.ShouldRetain(makeRec(560, 8.5, 12.0)) {
		t.Fatalf("expected circular course wrap delta (17°) to retain immediately")
	}

	// Swath-triggered burst mode retains 100% of raw frames.
	f.SetMode(AISWatchboxModeBurst)
	burstRetained := 0
	for sec := 600; sec < 660; sec += 5 {
		if f.ShouldRetain(makeRec(sec, 11.0, 145.0)) {
			burstRetained++
		}
	}
	if burstRetained != 12 {
		t.Fatalf("expected 100%% raw retention (12 frames) in swath_burst_raw mode, got %d", burstRetained)
	}
}
