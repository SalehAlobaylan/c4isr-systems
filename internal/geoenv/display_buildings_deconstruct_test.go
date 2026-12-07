package geoenv

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func buildTestBuildingsBin(t *testing.T) []byte {
	t.Helper()
	meta := []map[string]any{{
		"id": "b1", "cx": 0.0, "cy": 12.0, "cz": 0.0, "h": 12.0, "base": 0.0, "prov": 0, "area": 100.0,
	}}
	metaRaw, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	vCount := uint32(3)
	iCount := uint32(3)
	eCount := uint32(2)
	provPad := uint32(4) // 3 bytes + 1 padding byte
	var buf bytes.Buffer
	buf.WriteString("EMADBLD1")
	for _, v := range []uint32{1, 1, vCount, iCount, eCount, uint32(len(metaRaw))} {
		_ = binary.Write(&buf, binary.LittleEndian, v)
	}
	buf.Write(make([]byte, int(vCount)*12+int(vCount)*12+int(vCount)*16+int(provPad)+int(iCount)*4+int(eCount)*12))
	buf.Write(metaRaw)
	return buf.Bytes()
}

func TestValidBuildingsBin(t *testing.T) {
	blob := buildTestBuildingsBin(t)
	if !validBuildingsBin(blob) {
		t.Fatal("expected valid EMADBLD1 binary to pass")
	}
	badMagic := append([]byte(nil), blob...)
	badMagic[0] = 'X'
	if validBuildingsBin(badMagic) {
		t.Fatal("expected bad magic to fail")
	}
	truncated := blob[:len(blob)-1]
	if validBuildingsBin(truncated) {
		t.Fatal("expected truncated binary to fail")
	}
	badIndex := append([]byte(nil), blob...)
	idxStart := 32 + 3*12 + 3*12 + 3*16 + 4
	binary.LittleEndian.PutUint32(badIndex[idxStart:idxStart+4], 99)
	if validBuildingsBin(badIndex) {
		t.Fatal("expected out-of-range triangle index to fail")
	}
	badFloat := append([]byte(nil), blob...)
	binary.LittleEndian.PutUint32(badFloat[32:36], 0x7fc00000) // NaN
	if validBuildingsBin(badFloat) {
		t.Fatal("expected NaN vertex coordinate to fail")
	}
	format := displayFormat("buildings-bin-v1")
	if format.media != "application/octet-stream" || format.format != "display-buildings-bin" {
		t.Fatalf("unexpected format for buildings-bin-v1: %+v", format)
	}
}

func TestValidDeconstructMasks(t *testing.T) {
	bounds := [4]float64{46.6, 24.6, 46.8, 24.8}
	img := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	for y := range 16 {
		for x := range 16 {
			img.SetNRGBA(x, y, color.NRGBA{R: 200, G: 200, B: 200, A: 255})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	plates := make([]map[string]any, 0, 9)
	for i := range 9 {
		plates = append(plates, map[string]any{
			"id":       "01",
			"title":    "Layer",
			"layer":    "surface",
			"unit":     "m",
			"subtitle": "sub",
			"stats":    map[string]any{"ok": i},
			"mask":     pngBuf.Bytes(),
		})
	}
	data := map[string]any{
		"bounds": bounds,
		"width":  16,
		"height": 16,
		"method": "test method",
		"plates": plates,
		"sitingSites": []map[string]any{{
			"id": "site-1", "lon": 46.7, "lat": 24.7, "score": 88.5,
			"elevationM": 612.0, "slopeDeg": 2.4, "roadDistM": 120.0,
			"reasons": []string{"elevated line-of-sight vantage"},
		}},
	}
	raw, err := json.Marshal(data)
	if err != nil {
		t.Fatal(err)
	}
	if !validDeconstructMasks(raw, bounds) {
		t.Fatal("expected valid 9-plate deconstruct JSON to pass")
	}
	data["plates"] = plates[:8]
	rawShort, _ := json.Marshal(data)
	if validDeconstructMasks(rawShort, bounds) {
		t.Fatal("expected 8-plate deconstruct JSON to fail")
	}
}

func TestValidExposureGridBin(t *testing.T) {
	bounds := [4]float64{46.65, 24.65, 46.75, 24.75}
	nx, ny := uint16(8), uint16(8)
	var buf bytes.Buffer
	buf.WriteString("EMADEXP1")
	_ = binary.Write(&buf, binary.LittleEndian, nx)
	_ = binary.Write(&buf, binary.LittleEndian, ny)
	for _, b := range bounds {
		_ = binary.Write(&buf, binary.LittleEndian, b)
	}
	_ = binary.Write(&buf, binary.LittleEndian, float32(12500.0))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(15))
	buf.Write(make([]byte, int(nx)*int(ny)*8))
	blob := buf.Bytes()
	if !validExposureGridBin(blob, bounds) {
		t.Fatal("expected valid EMADEXP1 exposure grid to pass")
	}
	if validExposureGridBin(blob[:len(blob)-4], bounds) {
		t.Fatal("expected truncated EMADEXP1 grid to fail")
	}
}
