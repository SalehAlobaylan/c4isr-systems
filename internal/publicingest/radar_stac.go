package publicingest

import (
	"encoding/json"
	"net/url"
	"strings"
	"time"
)

const (
	NISARGSLCDataset     = "NISAR_L2_GSLC"
	OPERARTCS1Dataset    = "OPERA_L2_RTC-S1"
	OPERADSWxS1Dataset   = "OPERA_L3_DSWx-S1"
	OPERADistS1Dataset   = "OPERA_L3_DIST-ALERT-S1"
	HLSS30Dataset        = "HLSS30"
	HLSL30Dataset        = "HLSL30"
	CDSEBurstS1Dataset   = "sentinel-1-slc-burst"
	ASFCmrSTACURL        = "https://cmr.earthdata.nasa.gov/stac/ASF/search"
	LPCloudSTACURL       = "https://cmr.earthdata.nasa.gov/stac/LPCLOUD/search"
	RadarOpticalAdapterV = "emad-multimodal-stac-v1"
)

var allowedRadarHosts = map[string]bool{
	"datapool.asf.alaska.edu":                              true,
	"asf-cumulus-prod-protected.s3.us-west-2.amazonaws.com": true,
	"data.lpdaac.earthdatacloud.nasa.gov":                  true,
	"cmr.earthdata.nasa.gov":                               true,
	"planetarycomputer.microsoft.com":                      true,
	"catalogue.dataspace.copernicus.eu":                    true,
	"zipper.dataspace.copernicus.eu":                       true,
}

// MultiModalSceneMetadata extends SceneMetadata semantics for SAR (NISAR GSLC,
// Sentinel-1C/1D OPERA RTC/DSWx/DIST, CDSE Burst) and HLS optical granules.
type MultiModalSceneMetadata struct {
	Schema            string                `json:"schema"`
	ProviderID        string                `json:"providerId"`
	Collection        string                `json:"collection"`
	AcquiredAt        time.Time             `json:"acquiredAt"`
	Platform          string                `json:"platform"`
	Orbit             int                   `json:"orbit"`
	Frame             int                   `json:"frame,omitempty"`
	OrbitState        string                `json:"orbitState,omitempty"`
	Polarizations     []string              `json:"polarizations,omitempty"`
	FrequencyBand     string                `json:"frequencyBand,omitempty"`
	CloudCover        *float64              `json:"cloudCover,omitempty"`
	Geometry          json.RawMessage       `json:"geometry"`
	BBox              []float64             `json:"bbox"`
	Assets            map[string]SceneAsset `json:"assets"`
	RequiresEarthdata bool                  `json:"requiresEarthdata"`
	HistoricalRetired bool                  `json:"historicalRetired,omitempty"`
}

func allowedRadarAssetURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Fragment != "" || strings.Contains(u.Path, "..") || len(raw) > 2000 {
		return false
	}
	return allowedRadarHosts[strings.ToLower(u.Host)]
}

func validMultiModalPlatform(collection, platform string) (ok bool, retired bool) {
	p := strings.ToLower(strings.TrimSpace(platform))
	switch collection {
	case NISARGSLCDataset:
		return p == "nisar", false
	case OPERARTCS1Dataset, OPERADSWxS1Dataset, OPERADistS1Dataset, CDSEBurstS1Dataset:
		switch p {
		case "sentinel-1c", "sentinel-1d":
			return true, false
		case "sentinel-1a":
			// Sentinel-1A retired June 2026; retained strictly for historical replay.
			return true, true
		default:
			return false, false
		}
	case HLSS30Dataset:
		return p == "sentinel-2a" || p == "sentinel-2b" || p == "sentinel-2c" || p == "hls-s30", false
	case HLSL30Dataset:
		return p == "landsat-8" || p == "landsat-9" || p == "hls-l30", false
	default:
		return false, false
	}
}

// DecodeMultiModalSTAC validates NASA CMR/ASF/LPCLOUD STAC FeatureCollections
// for NISAR GSLC, OPERA RTC/DSWx/DIST, CDSE Sentinel-1 bursts, and HLS tiles.
func DecodeMultiModalSTAC(raw []byte, in FetchRequest) (Page, error) {
	fail := func() (Page, error) { return Page{}, &RetrievalError{Code: "invalid_response"} }
	if len(raw) > in.Admission.Policy.MaxResponseBytes {
		return fail()
	}
	var c struct {
		Type     string
		Features []json.RawMessage
	}
	if json.Unmarshal(raw, &c) != nil || c.Type != "FeatureCollection" || len(c.Features) > in.Admission.Policy.MaxRecordsPerPage {
		return fail()
	}
	out := Page{Records: []Record{}, CoverageFrom: in.From, CoverageTo: in.To}
	for _, original := range c.Features {
		var f struct {
			Type       string
			ID         string
			Collection string
			BBox       []float64
			Geometry   json.RawMessage
			Properties struct {
				Datetime      time.Time  `json:"datetime"`
				Updated       *time.Time `json:"updated"`
				Platform      string     `json:"platform"`
				Orbit         int        `json:"sat:relative_orbit"`
				OrbitState    string     `json:"sat:orbit_state"`
				Frame         int        `json:"nisar:frame"`
				Polarizations []string   `json:"sar:polarizations"`
				FrequencyBand string     `json:"sar:frequency_band"`
				CloudCover    *float64   `json:"eo:cloud_cover"`
			}
			Assets map[string]struct {
				Href string `json:"href"`
				Type string `json:"type"`
			}
		}
		if json.Unmarshal(original, &f) != nil || f.Type != "Feature" || !stacID.MatchString(f.ID) || len(f.BBox) != 4 || f.Properties.Datetime.IsZero() {
			return fail()
		}
		if f.Properties.Datetime.Before(in.From) || f.Properties.Datetime.After(in.To) {
			out.ExcludedRecords++
			continue
		}
		okPlatform, retired := validMultiModalPlatform(f.Collection, f.Properties.Platform)
		if !okPlatform {
			return fail()
		}
		b := in.Admission.Policy.AOI
		fb := Bounds{f.BBox[0], f.BBox[1], f.BBox[2], f.BBox[3]}
		if fb.Validate() != nil || fb.East < b.West || fb.West > b.East || fb.North < b.South || fb.South > b.North {
			return fail()
		}
		assets := map[string]SceneAsset{}
		for key, a := range f.Assets {
			if !allowedRadarAssetURL(a.Href) {
				continue
			}
			assets[key] = SceneAsset{Href: a.Href, MediaType: a.Type}
		}
		if len(assets) == 0 {
			return fail()
		}
		meta := MultiModalSceneMetadata{
			Schema:            "emad.multimodal-scene.v1",
			ProviderID:        f.ID,
			Collection:        f.Collection,
			AcquiredAt:        f.Properties.Datetime.UTC(),
			Platform:          strings.ToLower(strings.TrimSpace(f.Properties.Platform)),
			Orbit:             f.Properties.Orbit,
			Frame:             f.Properties.Frame,
			OrbitState:        strings.ToLower(strings.TrimSpace(f.Properties.OrbitState)),
			Polarizations:     f.Properties.Polarizations,
			FrequencyBand:     f.Properties.FrequencyBand,
			CloudCover:        f.Properties.CloudCover,
			Geometry:          f.Geometry,
			BBox:              f.BBox,
			Assets:            assets,
			RequiresEarthdata: f.Collection != CDSEBurstS1Dataset,
			HistoricalRetired: retired,
		}
		doc, _ := json.Marshal(meta)
		at := meta.AcquiredAt
		out.Records = append(out.Records, Record{
			ProviderRecordID:  f.ID,
			OriginalRecord:    original,
			ObservedAt:        &at,
			ProviderUpdatedAt: f.Properties.Updated,
			ReferenceURL:      ASFCmrSTACURL + "/" + url.PathEscape(f.ID),
			Scene:             doc,
		})
	}
	return out, nil
}
