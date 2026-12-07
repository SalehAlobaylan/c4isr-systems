package takbridge

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/alerts"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/geo"
	"github.com/SalehAlobaylan/c4isr-systems/internal/tracks"
)

var (
	ErrForbiddenPartition = errors.New("takbridge: partition forbidden for TAK/CoT bridge")
	ErrMissingPosition    = errors.New("takbridge: valid position is required for CoT event")
)

// ValidateBridgePartition restricts TAK/CoT bridging strictly to EXERCISE_OBSERVATION and EXERCISE_INPUT.
// EXERCISE_TRUTH and PUBLIC_EVIDENCE are always hard-rejected to preserve truth isolation and licensing boundaries.
func ValidateBridgePartition(p access.Partition) error {
	switch p {
	case access.ExerciseObservation, access.ExerciseInput:
		return nil
	case access.ExerciseTruth:
		return fmt.Errorf("%w: EXERCISE_TRUTH cannot leave evaluator partition", ErrForbiddenPartition)
	case access.PublicEvidence:
		return fmt.Errorf("%w: PUBLIC_EVIDENCE cannot be bridged over TAK/CoT", ErrForbiddenPartition)
	default:
		return fmt.Errorf("%w: unsupported partition %q", ErrForbiddenPartition, p)
	}
}

type BridgeObservation struct {
	Partition  access.Partition
	SourceUID  string
	CoTType    string
	Callsign   string
	ObservedAt time.Time
	Position   geo.Point
	AltitudeM  float64
	SpeedMps   *float64
	HeadingDeg *float64
	Remarks    string
}

func TrackToCoT(track tracks.Track, partition access.Partition, now time.Time) (Event, error) {
	if err := ValidateBridgePartition(partition); err != nil {
		return Event{}, err
	}
	if strings.TrimSpace(track.ID) == "" {
		return Event{}, fmt.Errorf("%w: track ID is required", ErrInvalidCoT)
	}
	if track.Position == nil {
		return Event{}, ErrMissingPosition
	}
	if isTruthMetadata(track.Metadata) {
		return Event{}, fmt.Errorf("%w: metadata indicates truth data", ErrForbiddenPartition)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	ts := now.Format(time.RFC3339)
	stale := now.Add(2 * time.Minute).Format(time.RFC3339)

	cotType := resolveTrackCoTType(track)
	callsign := strings.TrimSpace(track.ExternalRef)
	if callsign == "" {
		callsign = metadataString(track.Metadata, "callsign")
	}
	if callsign == "" {
		callsign = track.ID
	}

	var trackDetail *TrackDetail
	if track.Speed != nil || track.Heading != nil {
		td := &TrackDetail{}
		if track.Speed != nil {
			if math.IsNaN(*track.Speed) || math.IsInf(*track.Speed, 0) || *track.Speed < 0 {
				return Event{}, fmt.Errorf("%w: invalid track speed", ErrInvalidCoT)
			}
			spd := *track.Speed
			td.Speed = &spd
		}
		if track.Heading != nil {
			if math.IsNaN(*track.Heading) || math.IsInf(*track.Heading, 0) {
				return Event{}, fmt.Errorf("%w: invalid track heading", ErrInvalidCoT)
			}
			crs := *track.Heading
			td.Course = &crs
		}
		trackDetail = td
	}

	ev := Event{
		Version: "2.0",
		UID:     "EMAD-TRK-" + track.ID,
		Type:    cotType,
		How:     "m-g",
		Time:    ts,
		Start:   ts,
		Stale:   stale,
		Access:  string(partition),
		Point: &Point{
			Lat: track.Position.Lat,
			Lon: track.Position.Lng,
			Hae: 0,
			Ce:  25,
			Le:  25,
		},
		Detail: &Detail{
			Contact: &Contact{Callsign: callsign},
			Track:   trackDetail,
			Remarks: &Remarks{
				Source: "emad",
				Text:   fmt.Sprintf("partition=%s status=%s", partition, track.Status),
			},
		},
	}
	if err := ValidateCoT(ev); err != nil {
		return Event{}, err
	}
	return ev, nil
}

func AlertToCoT(alert alerts.Alert, pos *geo.Point, partition access.Partition, now time.Time) (Event, error) {
	if err := ValidateBridgePartition(partition); err != nil {
		return Event{}, err
	}
	if strings.TrimSpace(alert.ID) == "" {
		return Event{}, fmt.Errorf("%w: alert ID is required", ErrInvalidCoT)
	}
	if pos == nil {
		return Event{}, ErrMissingPosition
	}
	if isTruthMetadata(alert.SourceReference) {
		return Event{}, fmt.Errorf("%w: source reference indicates truth data", ErrForbiddenPartition)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	ts := now.Format(time.RFC3339)
	stale := now.Add(5 * time.Minute).Format(time.RFC3339)

	cotType := "b-a"
	if strings.EqualFold(string(alert.Severity), "critical") || strings.EqualFold(string(alert.Severity), "high") {
		cotType = "b-a-o-opn"
	}

	ev := Event{
		Version: "2.0",
		UID:     "EMAD-ALT-" + alert.ID,
		Type:    cotType,
		How:     "h-g-i-g-o",
		Time:    ts,
		Start:   ts,
		Stale:   stale,
		Access:  string(partition),
		Point: &Point{
			Lat: pos.Lat,
			Lon: pos.Lng,
			Hae: 0,
			Ce:  50,
			Le:  50,
		},
		Detail: &Detail{
			Contact: &Contact{Callsign: alert.Title},
			Remarks: &Remarks{
				Source: "emad-alert",
				Text:   fmt.Sprintf("[%s] %s: %s", alert.Severity, alert.Type, alert.Message),
			},
		},
	}
	if err := ValidateCoT(ev); err != nil {
		return Event{}, err
	}
	return ev, nil
}

func CoTToObservation(ev Event, defaultPartition access.Partition) (BridgeObservation, error) {
	if err := ValidateBridgePartition(defaultPartition); err != nil {
		return BridgeObservation{}, err
	}
	if err := ValidateCoT(ev); err != nil {
		return BridgeObservation{}, err
	}
	if rawAccess := strings.TrimSpace(ev.Access); rawAccess != "" {
		wirePart := access.Partition(rawAccess)
		if err := ValidateBridgePartition(wirePart); err != nil {
			return BridgeObservation{}, err
		}
		if wirePart != defaultPartition {
			return BridgeObservation{}, fmt.Errorf("%w: inbound access %q does not match bridge partition %q", ErrForbiddenPartition, wirePart, defaultPartition)
		}
	}

	obsTime, err := time.Parse(time.RFC3339Nano, ev.Time)
	if err != nil {
		obsTime, _ = time.Parse(time.RFC3339, ev.Time)
	}
	var callsign string
	var remarks string
	var speedPtr *float64
	var headPtr *float64
	if ev.Detail != nil {
		if ev.Detail.Contact != nil {
			callsign = strings.TrimSpace(ev.Detail.Contact.Callsign)
		}
		if ev.Detail.Remarks != nil {
			remarks = strings.TrimSpace(ev.Detail.Remarks.Text)
		}
		if ev.Detail.Track != nil {
			if ev.Detail.Track.Speed != nil {
				spd := *ev.Detail.Track.Speed
				speedPtr = &spd
			}
			if ev.Detail.Track.Course != nil {
				crs := *ev.Detail.Track.Course
				headPtr = &crs
			}
		}
	}
	return BridgeObservation{
		Partition:  defaultPartition,
		SourceUID:  ev.UID,
		CoTType:    ev.Type,
		Callsign:   callsign,
		ObservedAt: obsTime.UTC(),
		Position:   geo.Point{Lat: ev.Point.Lat, Lng: ev.Point.Lon},
		AltitudeM:  ev.Point.Hae,
		SpeedMps:   speedPtr,
		HeadingDeg: headPtr,
		Remarks:    remarks,
	}, nil
}

func resolveTrackCoTType(track tracks.Track) string {
	if ct := metadataString(track.Metadata, "cot_type"); ct != "" {
		return ct
	}
	switch strings.ToLower(metadataString(track.Metadata, "domain")) {
	case "ground", "land":
		return "a-u-G"
	case "sea", "maritime", "surface":
		return "a-u-S"
	default:
		return "a-u-A"
	}
}

func metadataString(meta map[string]any, key string) string {
	if meta == nil {
		return ""
	}
	raw, ok := meta[key]
	if !ok || raw == nil {
		return ""
	}
	s, ok := raw.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func isTruthMetadata(meta map[string]any) bool {
	if meta == nil {
		return false
	}
	if b, ok := meta["truth"].(bool); ok && b {
		return true
	}
	if strings.EqualFold(metadataString(meta, "partition"), string(access.ExerciseTruth)) {
		return true
	}
	if strings.EqualFold(metadataString(meta, "classification"), "truth") {
		return true
	}
	return false
}
