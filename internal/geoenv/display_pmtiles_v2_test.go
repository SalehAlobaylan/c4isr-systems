package geoenv

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func gzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func appendUvarint(buf []byte, v uint64) []byte {
	var tmp [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(tmp[:], v)
	return append(buf, tmp[:n]...)
}

func buildTestPMTilesV3(
	t *testing.T,
	tileID uint64,
	payload []byte,
	meta any,
	tileCompression, tileType, minZoom, maxZoom byte,
	bounds [4]float64,
) []byte {
	t.Helper()
	var dir []byte
	dir = appendUvarint(dir, 1)
	dir = appendUvarint(dir, tileID)
	dir = appendUvarint(dir, 1)
	dir = appendUvarint(dir, uint64(len(payload)))
	dir = appendUvarint(dir, 1)

	rootGz := gzipBytes(t, dir)
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	metaGz := gzipBytes(t, metaJSON)

	rootOff := uint64(127)
	metaOff := rootOff + uint64(len(rootGz))
	leafOff := metaOff + uint64(len(metaGz))
	tileOff := leafOff

	hdr := make([]byte, 127)
	copy(hdr[:7], "PMTiles")
	hdr[7] = 3
	vals := [11]uint64{
		rootOff, uint64(len(rootGz)),
		metaOff, uint64(len(metaGz)),
		leafOff, 0,
		tileOff, uint64(len(payload)),
		1, 1, 1,
	}
	for i, v := range vals {
		binary.LittleEndian.PutUint64(hdr[8+8*i:], v)
	}
	hdr[96] = 1
	hdr[97] = 2
	hdr[98] = tileCompression
	hdr[99] = tileType
	hdr[100] = minZoom
	hdr[101] = maxZoom
	for i, edge := range bounds {
		binary.LittleEndian.PutUint32(hdr[102+4*i:], uint32(int32(edge*1e7)))
	}
	hdr[118] = minZoom
	binary.LittleEndian.PutUint32(hdr[119:], uint32(int32(((bounds[0]+bounds[2])*0.5)*1e7)))
	binary.LittleEndian.PutUint32(hdr[123:], uint32(int32(((bounds[1]+bounds[3])*0.5)*1e7)))

	out := append(hdr, rootGz...)
	out = append(out, metaGz...)
	out = append(out, payload...)
	return out
}

func makeTestPNG256(t *testing.T) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 256, 256))
	for y := range 256 {
		for x := range 256 {
			img.SetNRGBA(x, y, color.NRGBA{R: 128, G: 0, B: 0, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestStreetArchiveV1AndV2Validation(t *testing.T) {
	bounds := [4]float64{46.7, 24.7, 46.8, 24.8}
	mvtPayload := gzipBytes(t, []byte{0x1a, 0x03, 'a', 'b', 'c'})

	v1Meta := map[string]any{
		"type":   "baselayer",
		"format": "pbf",
		"vector_layers": []map[string]any{
			{"id": "roads", "fields": map[string]string{"source_id": "String"}},
			{"id": "buildings", "fields": map[string]string{"source_id": "String"}},
			{"id": "water", "fields": map[string]string{"source_id": "String"}},
		},
	}
	v1Bytes := buildTestPMTilesV3(t, 5592405, mvtPayload, v1Meta, 2, 1, 12, 16, bounds)
	if !validStreetArchive(v1Bytes, bounds) {
		t.Fatal("expected valid street-pmtiles-v1 archive")
	}
	if validStreetArchiveV2(v1Bytes, bounds) {
		t.Fatal("street-pmtiles-v2 must reject buildings layer without height_m field")
	}

	v2Meta := map[string]any{
		"type":   "baselayer",
		"format": "pbf",
		"vector_layers": []map[string]any{
			{"id": "roads", "fields": map[string]string{"source_id": "String", "highway": "String"}},
			{"id": "buildings", "fields": map[string]string{"source_id": "String", "height_m": "Number"}},
			{"id": "water", "fields": map[string]string{"source_id": "String"}},
		},
	}
	// z10 minID = (4^10 - 1)/3 = 349525
	v2Bytes := buildTestPMTilesV3(t, 349525, mvtPayload, v2Meta, 2, 1, 10, 16, bounds)
	if !validStreetArchiveV2(v2Bytes, bounds) {
		t.Fatal("expected valid street-pmtiles-v2 archive")
	}
	if validStreetArchive(v2Bytes, bounds) {
		t.Fatal("v1 validator must reject z10..16 archive")
	}
}

func TestTerrainDemArchiveValidation(t *testing.T) {
	bounds := [4]float64{46.7, 24.7, 46.8, 24.8}
	pngTile := makeTestPNG256(t)
	meta := map[string]any{"type": "baselayer", "format": "png", "encoding": "terrarium"}
	// z8 minID = (4^8 - 1)/3 = 21845
	demBytes := buildTestPMTilesV3(t, 21845, pngTile, meta, 1, 2, 8, 12, bounds)
	if !validTerrainDemArchive(demBytes, bounds) {
		t.Fatal("expected valid terrain-dem-pmtiles-v1 archive")
	}

	badMeta := buildTestPMTilesV3(t, 21845, pngTile, map[string]any{"type": "baselayer", "format": "png", "encoding": "mapbox"}, 1, 2, 8, 12, bounds)
	if validTerrainDemArchive(badMeta, bounds) {
		t.Fatal("must reject non-terrarium encoding")
	}
	badTile := buildTestPMTilesV3(t, 21845, []byte("not-a-png"), meta, 1, 2, 8, 12, bounds)
	if validTerrainDemArchive(badTile, bounds) {
		t.Fatal("must reject non-PNG tile payload")
	}
	if displayFormat("terrain-dem-pmtiles-v1").media != "application/vnd.pmtiles" {
		t.Fatal("missing displayFormat for terrain-dem-pmtiles-v1")
	}
	if displayFormat("street-pmtiles-v2").media != "application/vnd.pmtiles" {
		t.Fatal("missing displayFormat for street-pmtiles-v2")
	}
}
