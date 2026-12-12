package googlecontext

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
)

const CompositeFormulaVersion = "emad.composite-activity.v1"

// ComputeCustomerValueScore blends owned Layer-1 open GIS metrics (>=55% weight)
// with an optional quantized Places Aggregate API intensity bin (<=45% weight)
// through a non-linear, non-invertible transformation so raw Google POI counts
// cannot be reverse-engineered from the persisted score.
func ComputeCustomerValueScore(open OpenAreaMetrics, googleAggregateCount *int64, profile string) (float64, string) {
	area := open.AreaKm2
	if area < 0.05 {
		area = 0.05
	}

	// Open-layer normalized components (0..1)
	openPlacesDensity := float64(open.PlaceFeatureCount) / area
	openRefDensity := float64(open.ReferenceFeatureCount) / area
	openEventDensity := float64(open.PublicEventCount) / area

	sOpenPlaces := math.Tanh(math.Log1p(openPlacesDensity) / 3.2)
	sOpenRef := math.Tanh(math.Log1p(openRefDensity) / 4.0)
	sOpenEvents := math.Tanh(math.Log1p(openEventDensity) / 2.0)

	var openBlend float64
	switch profile {
	case "emergency_access":
		openBlend = 0.45*sOpenPlaces + 0.35*sOpenRef + 0.20*sOpenEvents
	case "commercial_vitality":
		openBlend = 0.65*sOpenPlaces + 0.25*sOpenRef + 0.10*sOpenEvents
	default: // civil_infrastructure
		openBlend = 0.50*sOpenPlaces + 0.35*sOpenRef + 0.15*sOpenEvents
	}

	var rawScore float64
	if googleAggregateCount == nil {
		rawScore = openBlend * 100.0
	} else {
		// K-anonymity suppression floor + coarse density bucketing before
		// non-linear blending so exact raw Google counts (including 0..4 on small
		// cells) are mathematically non-recoverable from the persisted score.
		rawCount := *googleAggregateCount
		aggDensity := float64(rawCount) / area
		var bucketIntensity float64
		switch {
		case rawCount < 5 || aggDensity < 2.0:
			bucketIntensity = 0.12
		case aggDensity < 10.0:
			bucketIntensity = 0.35
		case aggDensity < 35.0:
			bucketIntensity = 0.62
		case aggDensity < 100.0:
			bucketIntensity = 0.82
		default:
			bucketIntensity = 0.96
		}
		// >=55% owned open data + <=45% quantized aggregate intensity
		rawScore = (0.58*openBlend + 0.42*bucketIntensity) * 100.0
	}

	if rawScore < 0 {
		rawScore = 0
	}
	if rawScore > 100 {
		rawScore = 100
	}
	// Round to nearest 0.5 to further prevent fine-grained inversion.
	score := math.Round(rawScore*2.0) / 2.0
	return score, classifyActivityBand(score)
}

func classifyActivityBand(score float64) string {
	switch {
	case score < 25:
		return "low"
	case score < 55:
		return "moderate"
	case score < 80:
		return "high"
	default:
		return "very_high"
	}
}

func boundsCenterAndRadius(b Bounds) (LatLng, float64) {
	center := LatLng{
		Latitude:  (b.South + b.North) / 2.0,
		Longitude: (b.West + b.East) / 2.0,
	}
	latSpanM := math.Abs(b.North-b.South) * 111320.0
	lonSpanM := math.Abs(b.East-b.West) * 111320.0 * math.Cos(center.Latitude*math.Pi/180.0)
	radius := math.Hypot(latSpanM, lonSpanM) / 2.0
	if radius < 100 {
		radius = 100
	}
	if radius > 50000 {
		radius = 50000
	}
	return center, math.Round(radius)
}

func hashRequest(parts ...string) string {
	h := sha256.New()
	for _, p := range parts {
		fmt.Fprintln(h, p)
	}
	return hex.EncodeToString(h.Sum(nil))
}
