package publicingest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/geo"
	"github.com/coder/websocket"
	"math"
	"strings"
	"sync"
	"time"
)

const AISAdapter = "aisstream-position-v1"
const AISURL = "wss://stream.aisstream.io/v0/stream"
const AISReference = "https://aisstream.io/documentation"
const AISDataset = "aisstream-position-reports"

const (
	AISWatchboxModeKeyframe = "keyframe_60s"
	AISWatchboxModeBurst    = "swath_burst_raw"
)

type aisKeyframeState struct {
	at       time.Time
	speedKt  *float64
	courseDg *float64
}

// AISKeyframeFilter implements EMAD's two-tier bandwidth-bounded AIS watchbox:
//   - Tier 1 (keyframe_60s): retains 1 frame/MMSI every 60s, or immediately on
//     |ΔSOG| > 1.5 kt, |ΔCOG| > 10°, or static Type 5/24 vessel metadata.
//   - Tier 2 (swath_burst_raw): retains 100% raw frames during satellite overpass windows.
type AISKeyframeFilter struct {
	mu   sync.Mutex
	mode string
	last map[string]aisKeyframeState
}

func NewAISKeyframeFilter(mode string) *AISKeyframeFilter {
	if mode != AISWatchboxModeBurst {
		mode = AISWatchboxModeKeyframe
	}
	return &AISKeyframeFilter{mode: mode, last: map[string]aisKeyframeState{}}
}

func (f *AISKeyframeFilter) SetMode(mode string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if mode == AISWatchboxModeBurst {
		f.mode = AISWatchboxModeBurst
	} else {
		f.mode = AISWatchboxModeKeyframe
	}
}

func (f *AISKeyframeFilter) ShouldRetain(rec Record) bool {
	if rec.Moving == nil {
		return true
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.mode == AISWatchboxModeBurst {
		return true
	}
	if staticMeta, ok := rec.Moving.Quality["staticMetadata"].(bool); ok && staticMeta {
		return true
	}
	mmsi := rec.Moving.IdentityClaim
	var speedKt *float64
	if rec.Moving.SpeedMPS != nil {
		v := *rec.Moving.SpeedMPS * 3600.0 / 1852.0
		speedKt = &v
	}
	prev, exists := f.last[mmsi]
	retain := !exists
	if exists {
		if rec.Moving.ObservedAt.Sub(prev.at) >= 60*time.Second {
			retain = true
		} else if speedKt != nil && prev.speedKt != nil && math.Abs(*speedKt-*prev.speedKt) > 1.5 {
			retain = true
		} else if rec.Moving.Course != nil && prev.courseDg != nil {
			diff := math.Abs(*rec.Moving.Course - *prev.courseDg)
			if diff > 180 {
				diff = 360 - diff
			}
			if diff > 10.0 {
				retain = true
			}
		}
	}
	if retain {
		f.last[mmsi] = aisKeyframeState{
			at:       rec.Moving.ObservedAt,
			speedKt:  speedKt,
			courseDg: rec.Moving.Course,
		}
	}
	return retain
}

func DecodeAIS(raw []byte, in FetchRequest) (*Record, error) {
	var frame struct {
		MessageType string `json:"MessageType"`
		Meta        struct {
			MMSI     int64  `json:"MMSI"`
			ShipName string `json:"ShipName"`
			Time     string `json:"time_utc"`
		} `json:"MetaData"`
		Message map[string]json.RawMessage `json:"Message"`
	}
	fail := func() (*Record, error) { return nil, &RetrievalError{Code: "invalid_ais_frame"} }
	if len(raw) > 65536 || json.Unmarshal(raw, &frame) != nil {
		return fail()
	}
	if frame.MessageType == "ShipStaticData" || frame.MessageType == "StaticDataReport" {
		return decodeAISStatic(raw, frame.MessageType, frame.Meta.MMSI, frame.Meta.ShipName, frame.Meta.Time, frame.Message[frame.MessageType], in)
	}
	if frame.MessageType != "PositionReport" && frame.MessageType != "StandardClassBPositionReport" && frame.MessageType != "ExtendedClassBPositionReport" {
		return nil, nil
	}
	var body struct {
		UserID   int64    `json:"UserID"`
		Valid    bool     `json:"Valid"`
		Lat      *float64 `json:"Latitude"`
		Lng      *float64 `json:"Longitude"`
		Speed    *float64 `json:"Sog"`
		Course   *float64 `json:"Cog"`
		Heading  *int     `json:"TrueHeading"`
		Accuracy bool     `json:"PositionAccuracy"`
		Status   *int     `json:"NavigationalStatus"`
	}
	if json.Unmarshal(frame.Message[frame.MessageType], &body) != nil || body.UserID != frame.Meta.MMSI {
		return fail()
	}
	if !body.Valid || body.Lat == nil || body.Lng == nil || *body.Lat == 91 || *body.Lng == 181 {
		return nil, nil
	}
	at, err := time.Parse(time.RFC3339Nano, frame.Meta.Time)
	if err != nil {
		at, err = time.Parse("2006-01-02 15:04:05.999999999 -0700 MST", frame.Meta.Time)
	}
	if err != nil {
		return fail()
	}
	point := geo.Point{Lng: *body.Lng, Lat: *body.Lat}
	if !point.Valid() {
		return fail()
	}
	// A bounded live capture can span beyond the query's starting timestamp.
	// Origin time comes from provider metadata, never the AIS UTC-second alone.
	if !within(in.Admission.Policy.AOI, point) || at.Before(in.Now.Add(-time.Duration(in.Admission.Policy.LookbackSeconds)*time.Second)) || at.After(time.Now().UTC().Add(5*time.Second)) {
		return nil, nil
	}
	speed := body.Speed
	if speed != nil {
		if *speed >= 102.3 {
			speed = nil
		} else {
			v := *speed * 1852 / 3600
			speed = &v
		}
	}
	course := body.Course
	if course != nil && *course >= 360 {
		course = nil
	}
	claims := map[string]any{"mmsi": fmt.Sprintf("%09d", body.UserID), "shipName": strings.TrimSpace(frame.Meta.ShipName), "navigationStatus": body.Status, "affiliation": "unassessed", "identityStatus": "self_reported_not_verified"}
	if body.Heading != nil && *body.Heading != 511 {
		claims["trueHeadingDegrees"] = *body.Heading
	}
	o := MovingObservation{Kind: "vessel", IdentityClaim: fmt.Sprintf("%09d", body.UserID), ObservedAt: at.UTC(), Position: point, SpeedMPS: speed, Course: course, Claims: claims, Quality: map[string]any{"positionAccuracyFlag": body.Accuracy, "messageType": frame.MessageType, "analystConfidence": nil, "upstreamLineage": "AISStream receiver aggregation; MMSI and names are unverified claims; no durable replay"}}
	if o.Validate(time.Now()) != nil {
		return fail()
	}
	return &Record{ProviderRecordID: fmt.Sprintf("mmsi:%09d:%s", body.UserID, at.UTC().Format(time.RFC3339Nano)), OriginalRecord: append(json.RawMessage(nil), raw...), ObservedAt: &o.ObservedAt, ReferenceURL: AISReference, Moving: &o}, nil
}
func (f *HTTPFetcher) fetchAIS(ctx context.Context, location Location, in FetchRequest) (Page, Retrieval, error) {
	meta := Retrieval{LocationID: location.ID, Discontinuous: true, CoverageMeaning: "Bounded live capture; reconnect gaps and upstream drops cannot be replayed."}
	captureStart := time.Now().UTC()
	p := Page{Records: []Record{}, CoverageFrom: captureStart, CoverageTo: captureStart.Add(time.Microsecond)}
	select {
	case f.aisSlots <- struct{}{}:
		defer func() { <-f.aisSlots }()
	case <-ctx.Done():
		return p, meta, ctx.Err()
	}
	conn, response, err := websocket.Dial(ctx, AISURL, &websocket.DialOptions{HTTPClient: f.client, CompressionMode: websocket.CompressionContextTakeover})
	if err != nil {
		return p, meta, &RetrievalError{Code: "ais_connection_unavailable"}
	}
	defer conn.CloseNow()
	conn.SetReadLimit(65536)
	if response == nil || !strings.Contains(response.Header.Get("Sec-WebSocket-Extensions"), "permessage-deflate") {
		return p, meta, &RetrievalError{Code: "ais_compression_required"}
	}
	if response != nil {
		meta.HTTPStatus = response.StatusCode
	}
	b := in.Admission.Policy.AOI
	sub, _ := json.Marshal(map[string]any{"APIKey": location.token, "BoundingBoxes": [][][]float64{{{b.South, b.West}, {b.North, b.East}}}, "FilterMessageTypes": []string{"PositionReport", "StandardClassBPositionReport", "ExtendedClassBPositionReport", "ShipStaticData", "StaticDataReport"}})
	write, cancel := context.WithTimeout(ctx, 2*time.Second)
	err = conn.Write(write, websocket.MessageText, sub)
	cancel()
	if err != nil {
		return p, meta, &RetrievalError{Code: "ais_subscription_unavailable"}
	}
	confirmed := false
	total := 0
	h := sha256.New()
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			if !confirmed {
				return p, meta, &RetrievalError{Code: "ais_subscription_not_confirmed"}
			}
			if !errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
				p.PartialReason = "ais_disconnected"
			}
			break
		}
		if location.token != "" && bytes.Contains(raw, []byte(location.token)) {
			return p, meta, &RetrievalError{Code: "ais_credential_echo_rejected"}
		}
		total += len(raw)
		if total > in.Admission.Policy.MaxResponseBytes {
			p.PartialReason = "stream_byte_budget"
			break
		}
		var control struct {
			Type    string `json:"MessageType"`
			Message struct {
				Compression bool `json:"CompressionEnabled"`
			} `json:"Message"`
			Error any `json:"error"`
		}
		if json.Unmarshal(raw, &control) != nil {
			return p, meta, &RetrievalError{Code: "invalid_ais_frame"}
		}
		if control.Type == "SubscriptionConfirmation" {
			if !control.Message.Compression {
				return p, meta, &RetrievalError{Code: "ais_compression_required"}
			}
			confirmed = true
			meta.CompressionEnabled = true
			continue
		}
		if control.Error != nil || control.Type == "Error" {
			return p, meta, &RetrievalError{Code: "ais_subscription_rejected"}
		}
		if !confirmed {
			return p, meta, &RetrievalError{Code: "ais_unconfirmed_data"}
		}
		record, err := DecodeAIS(raw, in)
		if err != nil {
			return p, meta, err
		}
		if record == nil {
			p.ExcludedRecords++
			continue
		}
		h.Write(raw)
		h.Write([]byte{10})
		p.Records = append(p.Records, *record)
		if len(p.Records) >= in.Admission.Policy.MaxRecordsPerPage {
			p.PartialReason = "stream_record_budget"
			break
		}
	}
	p.CoverageTo = time.Now().UTC()
	meta.ResponseHash = hex.EncodeToString(h.Sum(nil))
	meta.SelectionExcluded = p.ExcludedRecords
	return p, meta, nil
}

// decodeAISStatic extracts AIS Type 5 (ShipStaticData) and Type 24 (StaticDataReport)
// vessel dimensions (A+B length, C+D beam), IMO number, ship type, and static draught
// for SAR hull-length matching and Dark Ship-to-Ship (STS) draught-delta verification.
func decodeAISStatic(raw []byte, msgType string, mmsi int64, shipName, metaTime string, payload json.RawMessage, in FetchRequest) (*Record, error) {
	fail := func() (*Record, error) { return nil, &RetrievalError{Code: "invalid_ais_frame"} }
	var body struct {
		UserID               int64    `json:"UserID"`
		ImoNumber            int64    `json:"ImoNumber"`
		CallSign             string   `json:"CallSign"`
		Name                 string   `json:"Name"`
		Type                 int      `json:"Type"`
		MaximumStaticDraught *float64 `json:"MaximumStaticDraught"`
		Dimension            struct {
			A int `json:"A"`
			B int `json:"B"`
			C int `json:"C"`
			D int `json:"D"`
		} `json:"Dimension"`
		Latitude  *float64 `json:"Latitude"`
		Longitude *float64 `json:"Longitude"`
	}
	if json.Unmarshal(payload, &body) != nil || (body.UserID != 0 && body.UserID != mmsi) {
		return fail()
	}
	at, err := time.Parse(time.RFC3339Nano, metaTime)
	if err != nil {
		at, err = time.Parse("2006-01-02 15:04:05.999999999 -0700 MST", metaTime)
	}
	if err != nil {
		return fail()
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = strings.TrimSpace(shipName)
	}
	claims := map[string]any{
		"mmsi":           fmt.Sprintf("%09d", mmsi),
		"shipName":       name,
		"callSign":       strings.TrimSpace(body.CallSign),
		"shipType":       body.Type,
		"messageType":    msgType,
		"identityStatus": "self_reported_not_verified",
	}
	if body.ImoNumber > 0 {
		claims["imoNumber"] = body.ImoNumber
	}
	if length := body.Dimension.A + body.Dimension.B; length > 0 && length <= 500 {
		claims["lengthMetres"] = length
	}
	if beam := body.Dimension.C + body.Dimension.D; beam > 0 && beam <= 100 {
		claims["beamMetres"] = beam
	}
	if body.MaximumStaticDraught != nil && *body.MaximumStaticDraught > 0 && *body.MaximumStaticDraught <= 40 {
		claims["draughtMetres"] = *body.MaximumStaticDraught
	}
	b := in.Admission.Policy.AOI
	pos := geo.Point{Lng: (b.West + b.East) / 2, Lat: (b.South + b.North) / 2}
	if body.Latitude != nil && body.Longitude != nil {
		p := geo.Point{Lng: *body.Longitude, Lat: *body.Latitude}
		if p.Valid() && within(b, p) {
			pos = p
		}
	}
	o := MovingObservation{
		Kind:          "vessel",
		IdentityClaim: fmt.Sprintf("%09d", mmsi),
		ObservedAt:    at.UTC(),
		Position:      pos,
		Claims:        claims,
		Quality: map[string]any{
			"messageType":     msgType,
			"staticMetadata":  true,
			"upstreamLineage": "AISStream static vessel report (Type 5/24); self-reported dimensions and draught",
		},
	}
	return &Record{
		ProviderRecordID: fmt.Sprintf("mmsi-static:%09d:%s", mmsi, at.UTC().Format(time.RFC3339Nano)),
		OriginalRecord:   append(json.RawMessage(nil), raw...),
		ObservedAt:       &o.ObservedAt,
		ReferenceURL:     AISReference,
		Moving:           &o,
	}, nil
}
