package geoenv

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"image/png"
	"io"
	"math"
)

type pmtilesArchiveSpec struct {
	tileCompression      byte
	tileType             byte
	minZoomLo, minZoomHi byte
	maxZoomLo, maxZoomHi byte
	boundsTol            float64
	maxEntries           uint64
	maxTileCompressed    uint64
	maxTileInflated      int64
	maxTotalInflated     int
}

func validStreetArchive(raw []byte, bounds [4]float64) bool {
	return validatePMTilesArchive(raw, bounds, pmtilesArchiveSpec{
		tileCompression: 2, tileType: 1,
		minZoomLo: 12, minZoomHi: 12, maxZoomLo: 16, maxZoomHi: 16,
		boundsTol: 1e-6, maxEntries: 4096,
		maxTileCompressed: 1_000_000, maxTileInflated: 4 << 20, maxTotalInflated: 128 << 20,
	}, func(metadata []byte) bool {
		var document struct {
			Type, Format string
			Layers       []struct {
				ID     string
				Fields map[string]string
			} `json:"vector_layers"`
		}
		if json.Unmarshal(metadata, &document) != nil || document.Type != "baselayer" || document.Format != "pbf" || len(document.Layers) != 3 {
			return false
		}
		seen := map[string]bool{}
		for _, layer := range document.Layers {
			if (layer.ID != "roads" && layer.ID != "buildings" && layer.ID != "water") || seen[layer.ID] || layer.Fields["source_id"] != "String" {
				return false
			}
			seen[layer.ID] = true
		}
		return true
	}, func(tile []byte) bool {
		return len(tile) > 0 && tile[0] == 0x1a
	})
}

func validStreetArchiveV2(raw []byte, bounds [4]float64) bool {
	return validatePMTilesArchive(raw, bounds, pmtilesArchiveSpec{
		tileCompression: 2, tileType: 1,
		minZoomLo: 8, minZoomHi: 12, maxZoomLo: 14, maxZoomHi: 16,
		boundsTol: 1e-5, maxEntries: 16384,
		maxTileCompressed: 1_000_000, maxTileInflated: 4 << 20, maxTotalInflated: 256 << 20,
	}, func(metadata []byte) bool {
		var document struct {
			Type, Format string
			Layers       []struct {
				ID     string
				Fields map[string]string
			} `json:"vector_layers"`
		}
		if json.Unmarshal(metadata, &document) != nil || document.Type != "baselayer" || document.Format != "pbf" || len(document.Layers) != 3 {
			return false
		}
		seen := map[string]bool{}
		for _, layer := range document.Layers {
			if (layer.ID != "roads" && layer.ID != "buildings" && layer.ID != "water") || seen[layer.ID] || layer.Fields["source_id"] != "String" {
				return false
			}
			if layer.ID == "buildings" && layer.Fields["height_m"] != "Number" {
				return false
			}
			seen[layer.ID] = true
		}
		return true
	}, func(tile []byte) bool {
		return len(tile) > 0 && tile[0] == 0x1a
	})
}

func validTerrainDemArchive(raw []byte, bounds [4]float64) bool {
	return validatePMTilesArchive(raw, bounds, pmtilesArchiveSpec{
		tileCompression: 1, tileType: 2,
		minZoomLo: 0, minZoomHi: 14, maxZoomLo: 0, maxZoomHi: 15,
		boundsTol: 1e-5, maxEntries: 4096,
		maxTileCompressed: 512 << 10, maxTileInflated: 512 << 10, maxTotalInflated: 32 << 20,
	}, func(metadata []byte) bool {
		var document struct {
			Type     string `json:"type"`
			Format   string `json:"format"`
			Encoding string `json:"encoding"`
		}
		return json.Unmarshal(metadata, &document) == nil &&
			document.Type == "baselayer" && document.Format == "png" && document.Encoding == "terrarium"
	}, func(tile []byte) bool {
		if len(tile) < 8 || !bytes.Equal(tile[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
			return false
		}
		cfg, err := png.DecodeConfig(bytes.NewReader(tile))
		return err == nil && cfg.Width == 256 && cfg.Height == 256
	})
}

func validatePMTilesArchive(
	raw []byte,
	bounds [4]float64,
	spec pmtilesArchiveSpec,
	checkMeta func([]byte) bool,
	checkTile func([]byte) bool,
) bool {
	if len(raw) < 127 || string(raw[:7]) != "PMTiles" || raw[7] != 3 ||
		raw[96] != 1 || raw[97] != 2 || raw[98] != spec.tileCompression || raw[99] != spec.tileType ||
		raw[100] < spec.minZoomLo || raw[100] > spec.minZoomHi ||
		raw[101] < spec.maxZoomLo || raw[101] > spec.maxZoomHi || raw[100] > raw[101] {
		return false
	}
	for i, edge := range bounds {
		actual := float64(int32(binary.LittleEndian.Uint32(raw[102+4*i:]))) / 1e7
		if math.Abs(actual-edge) > spec.boundsTol {
			return false
		}
	}
	var sizes [8]uint64
	for i := range sizes {
		sizes[i] = binary.LittleEndian.Uint64(raw[8+8*i:])
		if sizes[i] > uint64(len(raw)) {
			return false
		}
	}
	root, rootLen, meta, metaLen, leaves, leavesLen, tiles, tilesLen := sizes[0], sizes[1], sizes[2], sizes[3], sizes[4], sizes[5], sizes[6], sizes[7]
	if root != 127 || rootLen == 0 || meta != root+rootLen || meta > 16384 || metaLen == 0 || leaves != meta+metaLen ||
		leavesLen != 0 || tiles != leaves || tilesLen == 0 || tiles+tilesLen != uint64(len(raw)) {
		return false
	}
	metadata, ok := inflateDisplay(raw[meta:leaves], 512<<10)
	if !ok || !checkMeta(metadata) {
		return false
	}
	directory, ok := inflateDisplay(raw[root:meta], 512<<10)
	if !ok {
		return false
	}
	r := bytes.NewReader(directory)
	count, err := binary.ReadUvarint(r)
	if err != nil || count == 0 || count > spec.maxEntries || count != binary.LittleEndian.Uint64(raw[80:88]) {
		return false
	}
	minID := ((uint64(1) << (2 * uint(raw[100]))) - 1) / 3
	maxID := ((uint64(1) << (2 * uint(raw[101]+1))) - 1) / 3
	var lastID, addressed uint64
	for i := range count {
		delta, err := binary.ReadUvarint(r)
		if err != nil || delta >= maxID || delta == 0 && i > 0 || lastID+delta >= maxID || lastID+delta < minID {
			return false
		}
		lastID += delta
	}
	for range count {
		run, err := binary.ReadUvarint(r)
		if err != nil || run == 0 || run > spec.maxEntries || addressed+run > spec.maxEntries {
			return false
		}
		addressed += run
	}
	if addressed != binary.LittleEndian.Uint64(raw[72:80]) {
		return false
	}
	lengths := make([]uint64, count)
	for i := range lengths {
		length, err := binary.ReadUvarint(r)
		if err != nil || length == 0 || length > spec.maxTileCompressed {
			return false
		}
		lengths[i] = length
	}
	var end uint64
	var total int
	verified := make(map[[2]uint64]bool)
	for i, length := range lengths {
		encoded, err := binary.ReadUvarint(r)
		if err != nil || encoded == 0 && i == 0 || encoded > tilesLen+1 {
			return false
		}
		offset := end
		if encoded != 0 {
			offset = encoded - 1
		}
		end = offset + length
		if end > tilesLen {
			return false
		}
		key := [2]uint64{offset, end}
		if !verified[key] {
			payload := raw[tiles+offset : tiles+end]
			var data []byte
			if spec.tileCompression == 2 {
				var ok bool
				data, ok = inflateDisplay(payload, spec.maxTileInflated)
				if !ok {
					return false
				}
			} else {
				if int64(len(payload)) > spec.maxTileInflated {
					return false
				}
				data = payload
			}
			total += len(data)
			if total > spec.maxTotalInflated || !checkTile(data) {
				return false
			}
			verified[key] = true
		}
	}
	return r.Len() == 0 && uint64(len(verified)) == binary.LittleEndian.Uint64(raw[88:96])
}

func inflateDisplay(raw []byte, maxBytes int64) ([]byte, bool) {
	r, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, false
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	return data, err == nil && int64(len(data)) <= maxBytes
}
