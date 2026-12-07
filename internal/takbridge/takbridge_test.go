package takbridge

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/alerts"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/geo"
	"github.com/SalehAlobaylan/c4isr-systems/internal/tracks"
)

func TestMarshalUnmarshalAndBounds(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	spd := 0.0
	crs := 0.0
	ev := Event{
		Version: "2.0",
		UID:     "EMAD-TEST-1",
		Type:    "a-u-A",
		How:     "m-g",
		Time:    now.Format(time.RFC3339),
		Start:   now.Format(time.RFC3339),
		Stale:   now.Add(2 * time.Minute).Format(time.RFC3339),
		Access:  string(access.ExerciseObservation),
		Point:   &Point{Lat: 24.7136, Lon: 46.6753, Hae: 612, Ce: 15, Le: 15},
		Detail: &Detail{
			Contact: &Contact{Callsign: "EAGLE-1"},
			Track:   &TrackDetail{Speed: &spd, Course: &crs},
			Remarks: &Remarks{Source: "emad", Text: "test contact"},
		},
	}

	raw, err := MarshalCoT(ev)
	if err != nil {
		t.Fatalf("MarshalCoT unexpected error: %v", err)
	}
	got, err := UnmarshalCoT(raw)
	if err != nil {
		t.Fatalf("UnmarshalCoT unexpected error: %v", err)
	}
	if got.UID != ev.UID || got.Detail == nil || got.Detail.Contact.Callsign != "EAGLE-1" {
		t.Fatalf("unexpected decoded CoT: %+v", got)
	}
	if got.Detail.Track == nil || got.Detail.Track.Speed == nil || *got.Detail.Track.Speed != 0.0 ||
		got.Detail.Track.Course == nil || *got.Detail.Track.Course != 0.0 {
		t.Fatalf("expected explicit 0.0 speed/course to be preserved across marshal/unmarshal")
	}

	badCoord := ev
	badCoord.Point = &Point{Lat: 95.0, Lon: 46.0}
	if _, err := MarshalCoT(badCoord); !errors.Is(err, ErrInvalidCoT) {
		t.Fatalf("expected ErrInvalidCoT for out-of-range lat, got %v", err)
	}

	missingPoint := ev
	missingPoint.Point = nil
	if _, err := MarshalCoT(missingPoint); !errors.Is(err, ErrInvalidCoT) {
		t.Fatalf("expected ErrInvalidCoT when point element is nil, got %v", err)
	}

	smuggled := append(append([]byte(nil), raw...), []byte("   <smuggled/>")...)
	if _, err := UnmarshalCoT(smuggled); !errors.Is(err, ErrInvalidCoT) {
		t.Fatalf("expected trailing smuggled element after whitespace to fail, got %v", err)
	}

	oversize := make([]byte, MaxCoTBytes+10)
	if _, err := UnmarshalCoT(oversize); !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("expected ErrPayloadTooLarge, got %v", err)
	}
}

func TestPartitionIsolationGuards(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	spd := 85.0
	hdg := 180.0
	trk := tracks.Track{
		ID:          "trk-1",
		ExternalRef: "RADAR-7",
		Status:      "ACTIVE",
		Position:    &geo.Point{Lat: 24.7, Lng: 46.7},
		Speed:       &spd,
		Heading:     &hdg,
	}

	for _, forbidden := range []access.Partition{access.ExerciseTruth, access.PublicEvidence, access.Partition("UNKNOWN")} {
		if _, err := TrackToCoT(trk, forbidden, now); !errors.Is(err, ErrForbiddenPartition) {
			t.Fatalf("TrackToCoT allowed forbidden partition %q: err=%v", forbidden, err)
		}
	}

	leaked := trk
	leaked.Metadata = map[string]any{"classification": "truth"}
	if _, err := TrackToCoT(leaked, access.ExerciseObservation, now); !errors.Is(err, ErrForbiddenPartition) {
		t.Fatalf("TrackToCoT failed to block truth metadata: %v", err)
	}

	ev, err := TrackToCoT(trk, access.ExerciseObservation, now)
	if err != nil {
		t.Fatalf("TrackToCoT valid observation failed: %v", err)
	}
	obs, err := CoTToObservation(ev, access.ExerciseObservation)
	if err != nil {
		t.Fatalf("CoTToObservation failed: %v", err)
	}
	if obs.Partition != access.ExerciseObservation || obs.Callsign != "RADAR-7" {
		t.Fatalf("unexpected observation: %+v", obs)
	}

	// Inbound packet claiming a different partition than the bridge config must be rejected
	if _, err := CoTToObservation(ev, access.ExerciseInput); !errors.Is(err, ErrForbiddenPartition) {
		t.Fatalf("expected wire partition override rejection, got %v", err)
	}
	ev.Access = string(access.ExerciseTruth)
	if _, err := CoTToObservation(ev, access.ExerciseInput); !errors.Is(err, ErrForbiddenPartition) {
		t.Fatalf("expected inbound truth rejection, got %v", err)
	}

	alt := alerts.Alert{
		ID:       "alt-1",
		Type:     "SENSOR_LOSS",
		Severity: "high",
		Title:    "Sector West",
		Message:  "Link degradation",
	}
	if _, err := AlertToCoT(alt, &geo.Point{Lat: 24.7, Lng: 46.7}, access.ExerciseTruth, now); !errors.Is(err, ErrForbiddenPartition) {
		t.Fatalf("AlertToCoT must reject EXERCISE_TRUTH")
	}
	leakedAlt := alt
	leakedAlt.SourceReference = map[string]any{"partition": string(access.ExerciseTruth)}
	if _, err := AlertToCoT(leakedAlt, &geo.Point{Lat: 24.7, Lng: 46.7}, access.ExerciseInput, now); !errors.Is(err, ErrForbiddenPartition) {
		t.Fatalf("AlertToCoT must reject SourceReference truth metadata")
	}
	altEv, err := AlertToCoT(alt, &geo.Point{Lat: 24.7, Lng: 46.7}, access.ExerciseInput, now)
	if err != nil || altEv.Type != "b-a-o-opn" {
		t.Fatalf("AlertToCoT failed: ev=%+v err=%v", altEv, err)
	}
}

func TestClientDisabledAndTLSEnforcement(t *testing.T) {
	ctx := context.Background()
	if _, err := Dial(ctx, Config{Enabled: false, Address: "127.0.0.1:8089"}); !errors.Is(err, ErrBridgeDisabled) {
		t.Fatalf("expected ErrBridgeDisabled when disabled, got %v", err)
	}
	if _, err := Dial(ctx, Config{
		Enabled:              true,
		Address:              "10.20.30.40:8089",
		Partition:            access.ExerciseObservation,
		InsecureLoopbackTest: true,
	}); !errors.Is(err, ErrTLSRequired) {
		t.Fatalf("expected ErrTLSRequired for non-loopback insecure test flag, got %v", err)
	}
}

func TestClientBidirectionalLoopbackAndRateLimit(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	srvReceived := make(chan Event, 4)
	srvErr := make(chan error, 1)
	go func() {
		conn, acceptErr := ln.Accept()
		if acceptErr != nil {
			srvErr <- acceptErr
			return
		}
		defer conn.Close()
		reader := bufio.NewReader(conn)
		line, readErr := reader.ReadBytes('\n')
		if readErr != nil {
			srvErr <- readErr
			return
		}
		ev, parseErr := UnmarshalCoT(bytes.TrimSpace(line))
		if parseErr != nil {
			srvErr <- parseErr
			return
		}
		srvReceived <- ev

		// Echo an inbound observation + a self-closing event without <point> would fail; send valid self-closing <detail>-free event
		now := time.Now().UTC()
		reply := Event{
			Version: "2.0",
			UID:     "TAK-FIELD-99",
			Type:    "a-f-G-U-C",
			How:     "h-e",
			Time:    now.Format(time.RFC3339),
			Start:   now.Format(time.RFC3339),
			Stale:   now.Add(2 * time.Minute).Format(time.RFC3339),
			Access:  string(access.ExerciseObservation),
			Point:   &Point{Lat: 24.75, Lon: 46.72, Hae: 620, Ce: 10, Le: 10},
			Detail:  &Detail{Contact: &Contact{Callsign: "BRAVO-2"}},
		}
		raw, _ := MarshalCoT(reply)
		_, _ = conn.Write(append(raw, '\n'))
		selfClosing := `<event version="2.0" uid="TAK-SELF-1" type="a-f-G" how="m-g" time="` +
			now.Format(time.RFC3339) + `" start="` + now.Format(time.RFC3339) + `" stale="` +
			now.Add(time.Minute).Format(time.RFC3339) + `"><point lat="24.7" lon="46.7" hae="0" ce="10" le="10"/></event>` + "\n"
		_, _ = conn.Write([]byte(selfClosing))
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client, err := Dial(ctx, Config{
		Enabled:              true,
		Address:              ln.Addr().String(),
		Partition:            access.ExerciseObservation,
		InsecureLoopbackTest: true,
		MaxEventsPerSec:      1, // burst = 2
	})
	if err != nil {
		t.Fatalf("Dial loopback: %v", err)
	}
	defer client.Close()

	now := time.Now().UTC()
	ev1, err := TrackToCoT(tracks.Track{
		ID:          "t-loop-1",
		ExternalRef: "ALPHA-1",
		Status:      "ACTIVE",
		Position:    &geo.Point{Lat: 24.71, Lng: 46.67},
	}, access.ExerciseObservation, now)
	if err != nil {
		t.Fatalf("TrackToCoT: %v", err)
	}
	if err := client.SendEvent(ctx, ev1); err != nil {
		t.Fatalf("SendEvent 1: %v", err)
	}

	select {
	case err := <-srvErr:
		t.Fatalf("mock TAK server error: %v", err)
	case got := <-srvReceived:
		if !strings.Contains(got.UID, "t-loop-1") {
			t.Fatalf("unexpected server received UID: %s", got.UID)
		}
	case <-ctx.Done():
		t.Fatal("timed out waiting for server CoT event")
	}

	inEv, err := client.ReadEvent(ctx)
	if err != nil {
		t.Fatalf("ReadEvent 1: %v", err)
	}
	obs, err := CoTToObservation(inEv, access.ExerciseObservation)
	if err != nil {
		t.Fatalf("CoTToObservation inbound: %v", err)
	}
	if obs.SourceUID != "TAK-FIELD-99" || obs.Partition != access.ExerciseObservation {
		t.Fatalf("unexpected inbound observation: %+v", obs)
	}

	inEv2, err := client.ReadEvent(ctx)
	if err != nil || inEv2.UID != "TAK-SELF-1" {
		t.Fatalf("ReadEvent 2 failed: ev=%+v err=%v", inEv2, err)
	}

	if err := client.SendEvent(ctx, ev1); err != nil {
		t.Fatalf("SendEvent 2 unexpected limit: %v", err)
	}
	if err := client.SendEvent(ctx, ev1); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("expected ErrRateLimited on 3rd immediate burst event, got %v", err)
	}
}
