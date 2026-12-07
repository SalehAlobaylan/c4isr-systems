package takbridge

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"time"
)

// MaxCoTBytes caps both outbound and inbound Cursor-on-Target XML payloads at 64 KiB.
const MaxCoTBytes = 64 * 1024

var (
	ErrPayloadTooLarge = errors.New("takbridge: CoT payload exceeds 64 KiB limit")
	ErrInvalidCoT      = errors.New("takbridge: invalid Cursor-on-Target event")
)

type Event struct {
	XMLName xml.Name `xml:"event"`
	Version string   `xml:"version,attr"`
	UID     string   `xml:"uid,attr"`
	Type    string   `xml:"type,attr"`
	How     string   `xml:"how,attr,omitempty"`
	Time    string   `xml:"time,attr"`
	Start   string   `xml:"start,attr"`
	Stale   string   `xml:"stale,attr"`
	Access  string   `xml:"access,attr,omitempty"`
	Point   *Point   `xml:"point"`
	Detail  *Detail  `xml:"detail,omitempty"`
}

type Point struct {
	Lat float64 `xml:"lat,attr"`
	Lon float64 `xml:"lon,attr"`
	Hae float64 `xml:"hae,attr"`
	Ce  float64 `xml:"ce,attr"`
	Le  float64 `xml:"le,attr"`
}

type Detail struct {
	Contact *Contact     `xml:"contact,omitempty"`
	Track   *TrackDetail `xml:"track,omitempty"`
	Remarks *Remarks     `xml:"remarks,omitempty"`
}

type Contact struct {
	Callsign string `xml:"callsign,attr"`
	Endpoint string `xml:"endpoint,attr,omitempty"`
}

type TrackDetail struct {
	Speed  *float64 `xml:"speed,attr,omitempty"`
	Course *float64 `xml:"course,attr,omitempty"`
}

type Remarks struct {
	Source string `xml:"source,attr,omitempty"`
	Text   string `xml:",chardata"`
}

func ValidateCoT(ev Event) error {
	if strings.TrimSpace(ev.UID) == "" || strings.TrimSpace(ev.Type) == "" {
		return fmt.Errorf("%w: uid and type are required", ErrInvalidCoT)
	}
	if len(ev.UID) > 256 || len(ev.Type) > 128 {
		return fmt.Errorf("%w: uid or type too long", ErrInvalidCoT)
	}
	if err := validatePoint(ev.Point); err != nil {
		return err
	}
	if ev.Detail != nil && ev.Detail.Track != nil {
		if ev.Detail.Track.Speed != nil {
			s := *ev.Detail.Track.Speed
			if math.IsNaN(s) || math.IsInf(s, 0) || s < 0 {
				return fmt.Errorf("%w: invalid track speed", ErrInvalidCoT)
			}
		}
		if ev.Detail.Track.Course != nil {
			c := *ev.Detail.Track.Course
			if math.IsNaN(c) || math.IsInf(c, 0) {
				return fmt.Errorf("%w: invalid track course", ErrInvalidCoT)
			}
		}
	}
	for _, ts := range []struct {
		name string
		val  string
	}{
		{"time", ev.Time},
		{"start", ev.Start},
		{"stale", ev.Stale},
	} {
		if ts.val == "" {
			return fmt.Errorf("%w: %s timestamp is required", ErrInvalidCoT, ts.name)
		}
		if _, err := time.Parse(time.RFC3339Nano, ts.val); err != nil {
			return fmt.Errorf("%w: invalid %s timestamp: %v", ErrInvalidCoT, ts.name, err)
		}
	}
	return nil
}

func validatePoint(p *Point) error {
	if p == nil {
		return fmt.Errorf("%w: point element is required", ErrInvalidCoT)
	}
	for _, f := range []float64{p.Lat, p.Lon, p.Hae, p.Ce, p.Le} {
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return fmt.Errorf("%w: non-finite coordinate component", ErrInvalidCoT)
		}
	}
	if p.Lat < -90 || p.Lat > 90 || p.Lon < -180 || p.Lon > 180 {
		return fmt.Errorf("%w: coordinates out of WGS84 bounds (%f, %f)", ErrInvalidCoT, p.Lat, p.Lon)
	}
	if p.Ce < 0 || p.Le < 0 {
		return fmt.Errorf("%w: negative circular/linear error bound", ErrInvalidCoT)
	}
	return nil
}

func MarshalCoT(ev Event) ([]byte, error) {
	if ev.Version == "" {
		ev.Version = "2.0"
	}
	if err := ValidateCoT(ev); err != nil {
		return nil, err
	}
	raw, err := xml.Marshal(ev)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidCoT, err)
	}
	if len(raw) > MaxCoTBytes {
		return nil, ErrPayloadTooLarge
	}
	return raw, nil
}

func UnmarshalCoT(data []byte) (Event, error) {
	var zero Event
	if len(data) == 0 {
		return zero, fmt.Errorf("%w: empty payload", ErrInvalidCoT)
	}
	if len(data) > MaxCoTBytes {
		return zero, ErrPayloadTooLarge
	}
	dec := xml.NewDecoder(bytes.NewReader(data))
	dec.Strict = true
	dec.Entity = map[string]string{}

	var root *xml.StartElement
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			return zero, fmt.Errorf("%w: missing <event element", ErrInvalidCoT)
		}
		if err != nil {
			return zero, fmt.Errorf("%w: xml decode failed: %v", ErrInvalidCoT, err)
		}
		switch t := tok.(type) {
		case xml.StartElement:
			cp := t.Copy()
			root = &cp
		case xml.CharData:
			if len(bytes.TrimSpace(t)) > 0 {
				return zero, fmt.Errorf("%w: unexpected text outside root element", ErrInvalidCoT)
			}
		case xml.Comment, xml.ProcInst:
			continue
		case xml.Directive:
			return zero, fmt.Errorf("%w: XML directives are disallowed", ErrInvalidCoT)
		default:
			return zero, fmt.Errorf("%w: unexpected XML token before root", ErrInvalidCoT)
		}
		if root != nil {
			break
		}
	}
	if root.Name.Local != "event" {
		return zero, fmt.Errorf("%w: expected root <event>, got <%s>", ErrInvalidCoT, root.Name.Local)
	}

	var ev Event
	if err := dec.DecodeElement(&ev, root); err != nil {
		return zero, fmt.Errorf("%w: xml decode failed: %v", ErrInvalidCoT, err)
	}

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return zero, fmt.Errorf("%w: trailing xml error: %v", ErrInvalidCoT, err)
		}
		switch t := tok.(type) {
		case xml.CharData:
			if len(bytes.TrimSpace(t)) > 0 {
				return zero, fmt.Errorf("%w: unexpected trailing character data", ErrInvalidCoT)
			}
		case xml.Comment:
			continue
		default:
			return zero, fmt.Errorf("%w: unexpected trailing XML token", ErrInvalidCoT)
		}
	}

	if err := ValidateCoT(ev); err != nil {
		return zero, err
	}
	return ev, nil
}
