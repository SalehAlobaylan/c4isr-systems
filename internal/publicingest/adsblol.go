package publicingest

import (
	"encoding/json"
	"fmt"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/geo"
	"math"
	"strings"
	"time"
)

const ADSBLolAdapter = "adsblol-readsb-v2"
const ADSBLolURL = "https://api.adsb.lol/v2/point"
const ADSBLolDataset = "adsblol-aircraft-integrity"

func adsblolURL(in FetchRequest) string {
	b := in.Admission.Policy.AOI
	cLat := (b.South + b.North) / 2
	cLon := (b.West + b.East) / 2
	spanLatNm := (b.North - b.South) * 60.0 / 2.0
	spanLonNm := (b.East - b.West) * 60.0 * math.Cos(cLat*math.Pi/180.0) / 2.0
	distNm := math.Ceil(math.Hypot(spanLatNm, spanLonNm))
	if distNm < 25 {
		distNm = 25
	}
	if distNm > 250 {
		distNm = 250
	}
	return fmt.Sprintf("%s/%.4f/%.4f/%d", ADSBLolURL, cLat, cLon, int(distNm))
}

// DecodeADSBLol decodes readsb v2 JSON responses from adsb.lol (live API or
// ODbL daily historical globe archives), preserving NACp, NIC, SIL, barometric
// and geometric altitudes for cross-domain GNSS degradation & spoofing analysis.
func DecodeADSBLol(raw []byte, in FetchRequest) (Page, error) {
	fail := func() (Page, error) { return Page{}, &RetrievalError{Code: "invalid_adsblol_response"} }
	if len(raw) > in.Admission.Policy.MaxResponseBytes {
		return fail()
	}
	var doc struct {
		Now      float64           `json:"now"`
		Aircraft []json.RawMessage `json:"ac"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Now <= 0 {
		return fail()
	}
	snapTime := time.Unix(int64(doc.Now), int64((doc.Now-math.Floor(doc.Now))*1e9)).UTC()
	p := Page{Records: []Record{}, CoverageFrom: in.From, CoverageTo: in.To}
	maxRecords := in.Admission.Policy.MaxRecordsPerPage

	for _, item := range doc.Aircraft {
		var ac struct {
			Hex      string          `json:"hex"`
			Flight   string          `json:"flight"`
			Lat      *float64        `json:"lat"`
			Lon      *float64        `json:"lon"`
			AltBaro  json.RawMessage `json:"alt_baro"`
			AltGeom  *float64        `json:"alt_geom"`
			GS       *float64        `json:"gs"`
			Track    *float64        `json:"track"`
			NACp     *int            `json:"nac_p"`
			NACv     *int            `json:"nac_v"`
			NIC      *int            `json:"nic"`
			SIL      *int            `json:"sil"`
			RC       *float64        `json:"rc"`
			SeenPos  *float64        `json:"seen_pos"`
			Squawk   string          `json:"squawk"`
		}
		if json.Unmarshal(item, &ac) != nil {
			return fail()
		}
		if ac.Lat == nil || ac.Lon == nil || strings.TrimSpace(ac.Hex) == "" {
			p.ExcludedRecords++
			continue
		}
		point := geo.Point{Lng: *ac.Lon, Lat: *ac.Lat}
		if !point.Valid() || !within(in.Admission.Policy.AOI, point) {
			p.ExcludedRecords++
			continue
		}
		obsAt := snapTime
		if ac.SeenPos != nil && *ac.SeenPos >= 0 && *ac.SeenPos <= 300 {
			obsAt = snapTime.Add(-time.Duration(*ac.SeenPos * float64(time.Second)))
		}
		if obsAt.Before(in.From) || obsAt.After(in.To.Add(5*time.Second)) {
			p.ExcludedRecords++
			continue
		}

		var baroFt *float64
		onGround := false
		if len(ac.AltBaro) > 0 && string(ac.AltBaro) != "null" {
			if string(ac.AltBaro) == `"ground"` {
				onGround = true
			} else {
				var v float64
				if json.Unmarshal(ac.AltBaro, &v) == nil && !math.IsNaN(v) && !math.IsInf(v, 0) {
					baroFt = &v
				}
			}
		}

		var speedMPS *float64
		if ac.GS != nil && !math.IsNaN(*ac.GS) && *ac.GS >= 0 {
			v := *ac.GS * 0.5144444444444445
			speedMPS = &v
		}
		var course *float64
		if ac.Track != nil && !math.IsNaN(*ac.Track) && *ac.Track >= 0 && *ac.Track <= 360 {
			v := math.Mod(*ac.Track, 360)
			course = &v
		}

		degraded := (ac.NACp != nil && *ac.NACp <= 6) || (ac.NIC != nil && *ac.NIC <= 6)
		var altDivergenceM *float64
		if baroFt != nil && ac.AltGeom != nil && !math.IsNaN(*ac.AltGeom) {
			diff := (*ac.AltGeom - *baroFt) * 0.3048
			altDivergenceM = &diff
		}

		identity := strings.ToLower(strings.TrimSpace(ac.Hex))
		claims := map[string]any{
			"icao24":                identity,
			"callsign":              strings.TrimSpace(ac.Flight),
			"onGround":              onGround,
			"squawk":                strings.TrimSpace(ac.Squawk),
			"nacP":                  ac.NACp,
			"nacV":                  ac.NACv,
			"nic":                   ac.NIC,
			"sil":                   ac.SIL,
			"rcMetres":              ac.RC,
			"gnssIntegrityDegraded": degraded,
			"affiliation":           "unassessed",
			"identityStatus":        "provider_claim_not_verified",
		}
		if baroFt != nil {
			claims["barometricAltitudeMetres"] = *baroFt * 0.3048
		}
		if ac.AltGeom != nil {
			claims["geometricAltitudeMetres"] = *ac.AltGeom * 0.3048
		}
		if altDivergenceM != nil {
			claims["baroGeomAltitudeDeltaMetres"] = *altDivergenceM
		}

		o := MovingObservation{
			Kind:          "aircraft",
			IdentityClaim: identity,
			ObservedAt:    obsAt,
			Position:      point,
			SpeedMPS:      speedMPS,
			Course:        course,
			Claims:        claims,
			Quality: map[string]any{
				"nacP":            ac.NACp,
				"nic":             ac.NIC,
				"upstreamLineage": "adsb.lol readsb v2 community feed (ODbL); navigation-quality indicator only, not causal jamming attribution",
			},
		}
		if o.Validate(in.Now) != nil {
			p.ExcludedRecords++
			continue
		}
		if maxRecords > 0 && len(p.Records) >= maxRecords {
			p.ExcludedRecords++
			p.PartialReason = "provider_record_cap"
			continue
		}
		p.Records = append(p.Records, Record{
			ProviderRecordID: fmt.Sprintf("adsblol:%s:%d", identity, obsAt.Unix()),
			OriginalRecord:   item,
			ObservedAt:       &obsAt,
			ReferenceURL:     ADSBLolURL,
			Moving:           &o,
		})
	}
	return p, nil
}
