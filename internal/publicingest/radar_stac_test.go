package publicingest

import (
	"encoding/json"
	"testing"
	"time"
)

func TestDecodeMultiModalSTAC_NISARAndSentinel1CD(t *testing.T) {
	from := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	to := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	raw := []byte(`{
		"type": "FeatureCollection",
		"features": [
			{
				"type": "Feature",
				"id": "NISAR_L2_PR_GSLC_012_045_A_088_2005_DHDH_A_20261110T031500",
				"collection": "NISAR_L2_GSLC",
				"bbox": [46.5, 24.5, 47.0, 25.0],
				"geometry": {"type":"Polygon","coordinates":[[[46.5,24.5],[47.0,24.5],[47.0,25.0],[46.5,25.0],[46.5,24.5]]]},
				"properties": {
					"datetime": "2026-11-10T03:15:00Z",
					"platform": "nisar",
					"sat:relative_orbit": 45,
					"sat:orbit_state": "ascending",
					"nisar:frame": 88,
					"sar:polarizations": ["HH", "HV"],
					"sar:frequency_band": "L"
				},
				"assets": {
					"data": {"href": "https://datapool.asf.alaska.edu/GSLC/NISAR_012.h5", "type": "application/x-hdf5"}
				}
			},
			{
				"type": "Feature",
				"id": "OPERA_L2_RTC-S1_T014-029112-IW1_20261115T024500Z_S1C_30_v1.0",
				"collection": "OPERA_L2_RTC-S1",
				"bbox": [49.4, 26.7, 50.1, 27.1],
				"geometry": {"type":"Polygon","coordinates":[[[49.4,26.7],[50.1,26.7],[50.1,27.1],[49.4,27.1],[49.4,26.7]]]},
				"properties": {
					"datetime": "2026-11-15T02:45:00Z",
					"platform": "sentinel-1c",
					"sat:relative_orbit": 14,
					"sat:orbit_state": "descending",
					"sar:polarizations": ["VV", "VH"],
					"sar:frequency_band": "C"
				},
				"assets": {
					"VV": {"href": "https://datapool.asf.alaska.edu/RTC/S1C_VV.tif", "type": "image/tiff"},
					"VH": {"href": "https://datapool.asf.alaska.edu/RTC/S1C_VH.tif", "type": "image/tiff"}
				}
			}
		]
	}`)
	req := FetchRequest{From: from, To: to}
	req.Admission.Policy = Policy{
		AOI:               Bounds{West: 34, South: 16, East: 56, North: 33},
		MaxResponseBytes:  1 << 20,
		MaxRecordsPerPage: 20,
	}
	page, err := DecodeMultiModalSTAC(raw, req)
	if err != nil {
		t.Fatalf("unexpected decode error: %v", err)
	}
	if len(page.Records) != 2 {
		t.Fatalf("expected 2 records, got %d", len(page.Records))
	}
	var nisar MetaCheck
	if err := json.Unmarshal(page.Records[0].Scene, &nisar); err != nil {
		t.Fatal(err)
	}
	if nisar.Platform != "nisar" || nisar.Frame != 88 || !nisar.RequiresEarthdata {
		t.Fatalf("unexpected NISAR metadata: %+v", nisar)
	}
}

type MetaCheck = MultiModalSceneMetadata

func TestDecodeMultiModalSTAC_RejectsUntrustedAssetHost(t *testing.T) {
	from := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	to := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	raw := []byte(`{
		"type": "FeatureCollection",
		"features": [{
			"type": "Feature",
			"id": "BAD_HOST_1",
			"collection": "NISAR_L2_GSLC",
			"bbox": [46.5, 24.5, 47.0, 25.0],
			"geometry": {"type":"Polygon","coordinates":[[[46.5,24.5],[47.0,24.5],[47.0,25.0],[46.5,25.0],[46.5,24.5]]]},
			"properties": {"datetime": "2026-11-10T03:15:00Z", "platform": "nisar"},
			"assets": {"data": {"href": "https://evil.example.com/file.h5", "type": "application/x-hdf5"}}
		}]
	}`)
	req := FetchRequest{From: from, To: to}
	req.Admission.Policy = Policy{
		AOI:               Bounds{West: 34, South: 16, East: 56, North: 33},
		MaxResponseBytes:  1 << 20,
		MaxRecordsPerPage: 20,
	}
	if _, err := DecodeMultiModalSTAC(raw, req); err == nil {
		t.Fatal("expected untrusted asset host to be rejected")
	}
}
