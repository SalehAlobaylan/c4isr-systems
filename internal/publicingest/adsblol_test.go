package publicingest

import (
	"testing"
	"time"
)

func TestDecodeADSBLol_CapturesNACpNICAndAltitudeDivergence(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	raw := []byte(`{
		"now": 1797768000.0,
		"ac": [
			{
				"hex": "7101AB",
				"flight": "SVA101 ",
				"lat": 24.7136,
				"lon": 46.6753,
				"alt_baro": 34000,
				"alt_geom": 36500,
				"gs": 450.0,
				"track": 295.0,
				"nac_p": 0,
				"nic": 0,
				"sil": 2,
				"seen_pos": 2.0
			}
		]
	}`)
	req := FetchRequest{From: now.Add(-time.Hour), To: now.Add(time.Minute), Now: now}
	req.Admission.Policy = Policy{
		AOI:               Bounds{West: 34, South: 16, East: 56, North: 33},
		MaxResponseBytes:  1 << 20,
		MaxRecordsPerPage: 100,
	}
	page, err := DecodeADSBLol(raw, req)
	if err != nil {
		t.Fatalf("unexpected decode error: %v", err)
	}
	if len(page.Records) != 1 {
		t.Fatalf("expected 1 aircraft record, got %d", len(page.Records))
	}
	claims := page.Records[0].Moving.Claims
	if degraded, _ := claims["gnssIntegrityDegraded"].(bool); !degraded {
		t.Fatalf("expected gnssIntegrityDegraded=true for nac_p=0/nic=0, got %+v", claims)
	}
	delta, ok := claims["baroGeomAltitudeDeltaMetres"].(float64)
	if !ok || delta < 700 {
		t.Fatalf("expected ~762m baro-geom altitude divergence, got %v", delta)
	}
}

func TestDecodeAIS_StaticType5ExtractsDimensionsAndDraught(t *testing.T) {
	now := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)
	raw := []byte(`{
		"MessageType": "ShipStaticData",
		"MetaData": {"MMSI": 403123456, "ShipName": "AL JUBAIL TANKER", "time_utc": "2026-12-20T11:55:00Z"},
		"Message": {
			"ShipStaticData": {
				"UserID": 403123456,
				"ImoNumber": 9876543,
				"CallSign": "HZAB1",
				"Name": "AL JUBAIL TANKER",
				"Type": 80,
				"MaximumStaticDraught": 14.5,
				"Dimension": {"A": 210, "B": 65, "C": 22, "D": 26}
			}
		}
	}`)
	req := FetchRequest{Now: now}
	req.Admission.Policy = Policy{
		AOI:             Bounds{West: 49.0, South: 26.5, East: 50.5, North: 27.5},
		LookbackSeconds: 3600,
	}
	rec, err := DecodeAIS(raw, req)
	if err != nil || rec == nil || rec.Moving == nil {
		t.Fatalf("expected valid Type 5 static record, got rec=%v err=%v", rec, err)
	}
	c := rec.Moving.Claims
	if c["lengthMetres"] != 275 || c["beamMetres"] != 48 || c["draughtMetres"] != 14.5 || c["imoNumber"] != int64(9876543) {
		t.Fatalf("unexpected static vessel claims: %+v", c)
	}
}
