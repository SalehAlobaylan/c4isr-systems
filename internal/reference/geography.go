package reference

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	db "github.com/SalehAlobaylan/c4isr-systems/internal/platform/db"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/httpx"
	"github.com/SalehAlobaylan/c4isr-systems/internal/publicingest"
	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
)

// Navigation editions have their own bounded admission. They never broaden a
// source connector's retrieval policy or replace immutable reference artifacts.
type GeographyInput struct {
	Staged   bool                `json:"staged,omitempty"`
	SourceID string              `json:"sourceId"`
	Label    string              `json:"label"`
	Version  string              `json:"version"`
	Rights   publicingest.Rights `json:"rights"`
	Receipt  json.RawMessage     `json:"receipt"`
	SHA256   string              `json:"sha256"`
	Artifact []byte              `json:"artifact"`
}
type GeographyEdition struct {
	GeographyInput
	ID         string    `json:"id"`
	AdmittedBy string    `json:"admittedBy"`
	AdmittedAt time.Time `json:"admittedAt"`
	Features   int       `json:"features"`
}

var geographicKey = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,160}$`)

func (s *Service) AdmitGeography(ctx context.Context, in GeographyInput) (GeographyEdition, bool, error) {
	var out GeographyEdition
	if e := require(ctx, "sources.manage"); e != nil {
		return out, false, e
	}
	p, r, _ := access.From(ctx)
	if p.Kind != "human" {
		return out, false, apperr.Forbidden("geography admission requires a registered human")
	}
	if e := access.RequireSource(ctx, in.SourceID); e != nil {
		return out, false, e
	}
	if len(in.Artifact) < 1 || len(in.Artifact) > 8<<20 || Hash(in.Artifact) != in.SHA256 || len(in.Label) < 1 || len(in.Label) > 200 || !geographicKey.MatchString(in.Version) || !in.Rights.RetainRaw || !in.Rights.AllowAnalysis || in.Rights.ID == "" || in.Rights.Attribution == "" || in.Rights.TermsURL == "" || len(in.Receipt) < 2 || len(in.Receipt) > 32768 {
		return out, false, apperr.Validation("invalid geography identity, receipt, rights or retained bytes")
	}
	terms, errURL := url.Parse(in.Rights.TermsURL)
	if errURL != nil || terms.Scheme != "https" || terms.Host == "" || terms.User != nil || in.Rights.LegalBasis == "" || in.Rights.ExpiresAt != nil && !in.Rights.ExpiresAt.After(time.Now()) {
		return out, false, apperr.Validation("invalid or expired geography rights")
	}
	var collection Collection
	if json.Unmarshal(in.Artifact, &collection) != nil || collection.Type != "FeatureCollection" || len(collection.CRS) > 0 || len(collection.Features) < 1 || len(collection.Features) > 5000 {
		return out, false, apperr.Validation("geography requires 1–5000 retained features")
	}
	spec, _ := json.Marshal(in)
	key := Hash(append([]byte(r.ID()+"/"), spec...))
	id := "geoedition_" + key[:32]
	raw := in.Artifact
	in.Artifact = nil
	out = GeographyEdition{in, id, p.ID, time.Now().UTC(), len(collection.Features)}
	duplicate := false
	err := db.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		if _, e := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, r.ID()+"/geography"); e != nil {
			return e
		}
		var old []byte
		e := tx.QueryRow(ctx, `SELECT document FROM geographic_editions WHERE id=$1`, id).Scan(&old)
		if e == nil {
			duplicate = true
			return json.Unmarshal(old, &out)
		}
		if !errors.Is(e, pgx.ErrNoRows) {
			return e
		}
		var sourceExists bool
		if e = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM sources WHERE id=$1)`, in.SourceID).Scan(&sourceExists); e != nil {
			return e
		}
		if !sourceExists {
			return apperr.NotFound("geography source", "unavailable")
		}
		encoded, _ := json.Marshal(out)
		if _, e = tx.Exec(ctx, `INSERT INTO geographic_editions(id,source_id,document,artifact,spec_hash) VALUES($1,$2,$3,$4,$5)`, id, in.SourceID, encoded, raw, key); e != nil {
			return e
		}
		for _, f := range collection.Features {
			prop := f.Properties
			get := func(k string) string { v, _ := prop[k].(string); return v }
			k, parent, kind, name := get("key"), get("parentKey"), get("kind"), get("name")
			if !geographicKey.MatchString(k) || (parent != "" && !geographicKey.MatchString(parent)) || name == "" || len(name) > 200 || !strings.Contains("|country|region|governorate|place|study|", "|"+kind+"|") {
				return apperr.Validation("invalid geographic feature identity or hierarchy")
			}
			if len(f.CRS) > 0 {
				return apperr.Validation("embedded feature CRS is forbidden")
			}
			var g map[string]any
			if json.Unmarshal(f.Geometry, &g) != nil || g["crs"] != nil || (g["type"] != "Polygon" && g["type"] != "MultiPolygon" && g["type"] != "Point") {
				return apperr.Validation("geography requires explicit WGS84 polygons or place points")
			}
			if (kind == "place") != (g["type"] == "Point") {
				return apperr.Validation("place locations require points; country, region and study scopes require polygons")
			}
			var valid bool
			if e = tx.QueryRow(ctx, `WITH g AS(SELECT ST_SetSRID(ST_GeomFromGeoJSON($1),4326) g) SELECT ST_IsValid(g) AND NOT ST_IsEmpty(g) AND ST_NDims(g)=2 AND ST_NPoints(g)<=100000 AND ST_XMin(g)>=-180 AND ST_XMax(g)<=180 AND ST_YMin(g)>=-90 AND ST_YMax(g)<=90 FROM g`, string(f.Geometry)).Scan(&valid); e != nil {
				return apperr.Validation("invalid geographic geometry")
			}
			if !valid {
				return apperr.Validation("geographic geometry exceeds WGS84, validity or size bounds")
			}
			attrs, _ := json.Marshal(prop)
			aliases := get("aliases")
			if len(aliases) > 2000 {
				return apperr.Validation("geographic aliases exceed budget")
			}
			_, e = tx.Exec(ctx, `INSERT INTO geographic_regions(id,edition_id,source_id,region_key,parent_key,kind,name,aliases,geometry,properties) VALUES($1,$2,$3,$4,$5,$6,$7,$8,ST_SetSRID(ST_GeomFromGeoJSON($9),4326),$10)`, id+":"+k, id, in.SourceID, k, parent, kind, name, aliases, string(f.Geometry), attrs)
			if e != nil {
				return e
			}
		}
		return nil
	})
	return out, duplicate, err
}

// GeographyDiscoveryCTE selects complete per-source release heads for display discovery.
const GeographyDiscoveryCTE = `WITH chosen AS(SELECT region_id AS id FROM geographic_region_current) `

func (s *Service) Geography(ctx context.Context, q, parent, kind, id string, offset int, selectors ...string) (Viewport, error) {
	out := Viewport{Type: "FeatureCollection", Features: []Feature{}}
	if e := require(ctx, "sources.read"); e != nil {
		return out, e
	}
	if kind != "" && !strings.Contains("|country|region|governorate|place|study|", "|"+kind+"|") {
		return out, apperr.Validation("invalid geographic kind")
	}
	if len(q) > 160 || len(parent) > 160 || len(id) > 256 || offset < 0 || offset > 100000 {
		return out, apperr.Validation("invalid geographic selection")
	}
	source, release, edition := "", "", ""
	if len(selectors) > 0 {
		source = selectors[0]
	}
	if len(selectors) > 1 {
		release = selectors[1]
	}
	if len(selectors) > 2 {
		edition = selectors[2]
	}
	if len(source) > 512 || len(release) > 160 || len(edition) > 160 || id != "" && (q != "" || parent != "" || kind != "" || offset != 0) || release != "" && edition != "" {
		return out, apperr.Validation("conflicting geographic discovery and exact selection")
	}
	// Exact retained IDs never pass through latest discovery. An explicit
	// edition/release likewise keeps its own complete source-qualified hierarchy.
	joinCurrent := `JOIN geographic_region_current c ON c.region_id=g.id AND c.scope_id=g.scope_id `
	if id != "" || release != "" || edition != "" {
		joinCurrent = ""
	}
	// Two-stage paged query: rank, count, and slice <= 300 rows BEFORE calling
	// ST_AsGeoJSON / ST_XMin / ST_YMin / jsonb_build_object on polygons.
	// When $1 is non-empty, include an indexable LIKE pre-filter backed by
	// geographic_regions_search_trgm (gin_trgm_ops) alongside exact/alias matching.
	query := `WITH paged AS (
 SELECT g.id, g.scope_id, emad_geographic_match_v1(g.name,g.aliases,$1) AS match_kind, count(*) OVER() AS total_count,
  CASE emad_geographic_match_v1(g.name,g.aliases,$1) WHEN 'exact' THEN 0 WHEN 'alias' THEN 1 ELSE 2 END AS match_rank,
  g.kind, g.name
 FROM geographic_regions g ` + joinCurrent + `
 WHERE ($1='' OR (
   (emad_geographic_search_ar_v1($1)<>'' AND emad_geographic_search_ar_v1(g.name || ' ' || g.aliases) LIKE '%' || replace(replace(replace(emad_geographic_search_ar_v1($1), E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%')
   OR (emad_geographic_search_ar_v1($1)='' AND emad_geographic_match_v1(g.name,g.aliases,$1) IS NOT NULL)
 )) AND ($1='' OR emad_geographic_match_v1(g.name,g.aliases,$1) IS NOT NULL)
   AND ($2='' OR g.parent_key=$2) AND ($3='' OR g.kind=$3) AND ($4='' OR g.id=$4)
   AND ($6::text='' OR g.source_id=$6)
   AND ($7::text='' OR EXISTS(SELECT 1 FROM geographic_release_editions re WHERE re.release_id=$7 AND re.edition_id=g.edition_id))
   AND ($8::text='' OR g.edition_id=$8)
 ORDER BY match_rank, g.kind, g.name, g.id
 LIMIT 300 OFFSET $5
)
SELECT g.id, ST_AsGeoJSON(g.geometry,17),
 g.properties||jsonb_build_object('regionKey',g.region_key,'parentKey',g.parent_key,'kind',g.kind,'name',g.name,'releaseId',(SELECT h.release_id FROM geographic_release_heads h WHERE h.source_id=g.source_id AND EXISTS(SELECT 1 FROM geographic_release_editions re WHERE re.release_id=h.release_id AND re.edition_id=g.edition_id)),'editionId',g.edition_id,'sourceId',g.source_id,'version',e.document->>'version','rights',e.document->'rights','sha256',e.document->>'sha256','admittedAt',e.document->>'admittedAt','admittedBy',e.document->>'admittedBy','attribution',e.document#>>'{rights,attribution}','receipt',e.document->'receipt','bounds',jsonb_build_array(ST_XMin(g.geometry),ST_YMin(g.geometry),ST_XMax(g.geometry),ST_YMax(g.geometry))),
 p.match_kind, p.total_count
FROM paged p
JOIN geographic_regions g ON g.id=p.id AND g.scope_id=p.scope_id
JOIN geographic_editions e ON e.id=g.edition_id AND e.scope_id=g.scope_id
ORDER BY p.match_rank, p.kind, p.name, p.id`
	rows, e := db.Scoped(s.pool).Query(ctx, query, q, parent, kind, id, offset, source, release, edition)
	if e != nil {
		return out, e
	}
	defer rows.Close()
	for rows.Next() {
		f := Feature{Type: "Feature"}
		var props, geometry []byte
		var match *string
		if e = rows.Scan(&f.ID, &geometry, &props, &match, &out.Matched); e != nil {
			return out, e
		}
		f.Geometry = geometry
		if e = json.Unmarshal(props, &f.Properties); e != nil {
			return out, e
		}
		if match != nil {
			f.Properties["matchBasis"] = *match
		}
		if release != "" {
			f.Properties["releaseId"] = release
		}
		out.Features = append(out.Features, f)
	}
	out.Offset = offset
	out.Truncated = out.Matched > offset+len(out.Features)
	if out.Truncated {
		next := offset + len(out.Features)
		out.NextOffset = &next
	}
	return out, rows.Err()
}

func (h *Handler) mountGeography(r chi.Router) {
	h.mountAvailability(r)
	h.mountReleases(r)
	h.mountPlaceHandoffs(r)
	r.Post("/geography/editions", func(w http.ResponseWriter, r *http.Request) {
		var in GeographyInput
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 12<<20))
		dec.DisallowUnknownFields()
		if dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF {
			httpx.Error(w, apperr.Validation("invalid geography admission"))
			return
		}
		v, duplicate, e := h.s.AdmitGeography(r.Context(), in)
		if e != nil {
			httpx.Error(w, e)
			return
		}
		status := 201
		if duplicate {
			status = 200
		}
		httpx.JSON(w, status, v)
	})
	r.Get("/geography/regions", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		for key, values := range q {
			if !map[string]bool{"q": true, "parent": true, "kind": true, "id": true, "offset": true, "source_id": true, "release_id": true, "edition_id": true}[key] || len(values) != 1 {
				httpx.Error(w, apperr.Validation("invalid or ambiguous geography query"))
				return
			}
		}
		offset := 0
		if raw := q.Get("offset"); raw != "" {
			var err error
			offset, err = strconv.Atoi(raw)
			if err != nil {
				httpx.Error(w, apperr.Validation("invalid geography offset"))
				return
			}
		}
		v, e := h.s.Geography(r.Context(), q.Get("q"), q.Get("parent"), q.Get("kind"), q.Get("id"), offset, q.Get("source_id"), q.Get("release_id"), q.Get("edition_id"))
		if e != nil {
			httpx.Error(w, e)
			return
		}
		httpx.JSON(w, 200, v)
	})
}
