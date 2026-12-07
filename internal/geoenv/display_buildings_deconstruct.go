package geoenv

import (
	"bytes"
	"encoding/binary"
	"image/png"
	"math"
)

const buildingsBinMagic = "EMADBLD1"

func validBuildingsBin(raw []byte) bool {
	if len(raw) < 32 || int64(len(raw)) > maxDisplayBytes || string(raw[:8]) != buildingsBinMagic {
		return false
	}
	version := binary.LittleEndian.Uint32(raw[8:12])
	bCount := binary.LittleEndian.Uint32(raw[12:16])
	vCount := binary.LittleEndian.Uint32(raw[16:20])
	iCount := binary.LittleEndian.Uint32(raw[20:24])
	eCount := binary.LittleEndian.Uint32(raw[24:28])
	metaLen := binary.LittleEndian.Uint32(raw[28:32])
	if version != 1 || bCount < 1 || vCount < 3 || iCount < 3 || iCount%3 != 0 || eCount%2 != 0 || metaLen < 2 {
		return false
	}
	provBytes := uint64(vCount) + ((4 - (uint64(vCount) % 4)) & 3)
	expected := 32 +
		uint64(vCount)*12 +
		uint64(vCount)*12 +
		uint64(vCount)*16 +
		provBytes +
		uint64(iCount)*4 +
		uint64(eCount)*12 +
		uint64(metaLen)
	if expected != uint64(len(raw)) {
		return false
	}
	posEnd := 32 + int(vCount)*12 + int(vCount)*12 + int(vCount)*16
	for off := 32; off < posEnd; off += 4 {
		v := math.Float32frombits(binary.LittleEndian.Uint32(raw[off : off+4]))
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return false
		}
	}
	idxStart := posEnd + int(provBytes)
	idxEnd := idxStart + int(iCount)*4
	for off := idxStart; off < idxEnd; off += 4 {
		if binary.LittleEndian.Uint32(raw[off:off+4]) >= vCount {
			return false
		}
	}
	edgeEnd := idxEnd + int(eCount)*12
	for off := idxEnd; off < edgeEnd; off += 4 {
		v := math.Float32frombits(binary.LittleEndian.Uint32(raw[off : off+4]))
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			return false
		}
	}
	metaRaw := raw[len(raw)-int(metaLen):]
	var meta []struct {
		ID   string  `json:"id"`
		CX   float64 `json:"cx"`
		CY   float64 `json:"cy"`
		CZ   float64 `json:"cz"`
		H    float64 `json:"h"`
		Base float64 `json:"base"`
		Prov int     `json:"prov"`
		Area float64 `json:"area"`
	}
	if !strictDisplayJSON(metaRaw, &meta) || len(meta) != int(bCount) {
		return false
	}
	for _, m := range meta {
		if m.ID == "" || m.H <= 0 || m.Prov < 0 || m.Prov > 3 {
			return false
		}
	}
	return true
}

func validDeconstructMasks(raw []byte, bounds [4]float64) bool {
	var v struct {
		Bounds [4]float64 `json:"bounds"`
		Width  int        `json:"width"`
		Height int        `json:"height"`
		Method string     `json:"method"`
		Plates []struct {
			ID       string         `json:"id"`
			Title    string         `json:"title"`
			Layer    string         `json:"layer"`
			Unit     string         `json:"unit"`
			Subtitle string         `json:"subtitle"`
			Stats    map[string]any `json:"stats"`
			Mask     []byte         `json:"mask"`
		} `json:"plates"`
		SitingSites []struct {
			ID         string   `json:"id"`
			Lon        float64  `json:"lon"`
			Lat        float64  `json:"lat"`
			Score      float64  `json:"score"`
			ElevationM float64  `json:"elevationM"`
			SlopeDeg   float64  `json:"slopeDeg"`
			RoadDistM  float64  `json:"roadDistM"`
			Reasons    []string `json:"reasons"`
		} `json:"sitingSites"`
	}
	if !strictDisplayJSON(raw, &v) || v.Width < 2 || v.Width > 1024 || v.Height < 2 || v.Height > 1024 ||
		v.Method == "" || len(v.Plates) != 9 {
		return false
	}
	for i, b := range bounds {
		if math.Abs(b-v.Bounds[i]) > 1e-9 {
			return false
		}
	}
	for _, plate := range v.Plates {
		if plate.ID == "" || plate.Title == "" || plate.Layer == "" || len(plate.Mask) == 0 || len(plate.Mask) > 2<<20 {
			return false
		}
		cfg, err := png.DecodeConfig(bytes.NewReader(plate.Mask))
		if err != nil || cfg.Width != v.Width || cfg.Height != v.Height {
			return false
		}
	}
	for _, site := range v.SitingSites {
		if site.ID == "" || site.Score < 0 || site.Score > 100 ||
			site.Lon < bounds[0]-1e-6 || site.Lon > bounds[2]+1e-6 ||
			site.Lat < bounds[1]-1e-6 || site.Lat > bounds[3]+1e-6 {
			return false
		}
	}
	return true
}

const exposureGridMagic = "EMADEXP1"

func validExposureGridBin(raw []byte, bounds [4]float64) bool {
	if len(raw) < 52 || int64(len(raw)) > maxDisplayBytes || string(raw[:8]) != exposureGridMagic {
		return false
	}
	nx := binary.LittleEndian.Uint16(raw[8:10])
	ny := binary.LittleEndian.Uint16(raw[10:12])
	if nx < 2 || ny < 2 || nx > 1024 || ny > 1024 {
		return false
	}
	var hdrBounds [4]float64
	for i := range 4 {
		bits := binary.LittleEndian.Uint64(raw[12+i*8 : 20+i*8])
		v := math.Float64frombits(bits)
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Abs(v-bounds[i]) > 1e-6 {
			return false
		}
		hdrBounds[i] = v
	}
	if hdrBounds[0] >= hdrBounds[2] || hdrBounds[1] >= hdrBounds[3] {
		return false
	}
	cellAreaBits := binary.LittleEndian.Uint32(raw[44:48])
	cellArea := math.Float32frombits(cellAreaBits)
	if math.IsNaN(float64(cellArea)) || math.IsInf(float64(cellArea), 0) || cellArea <= 0 {
		return false
	}
	expected := uint64(52) + uint64(nx)*uint64(ny)*8
	return expected == uint64(len(raw))
}
