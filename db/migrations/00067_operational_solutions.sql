-- +goose Up
-- Wave 5: Persisted operational solution runs (Solutions 1-5) and multi-pass
-- maritime SAR detections for PostGIS ST_DWithin / DBSCAN persistence filtering.

CREATE TABLE operational_solution_runs (
 id text PRIMARY KEY,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 solution_kind text NOT NULL CHECK (solution_kind IN ('road_triage','maritime_mda','oil_slick','desert_mobility','gnss_ew','tip_and_cue')),
 data_origin text NOT NULL CHECK (data_origin IN ('live_postgis','hybrid_postgis_fixture','pinned_qualification_fixture')),
 corridor text NOT NULL DEFAULT '',
 summary jsonb NOT NULL DEFAULT '{}'::jsonb,
 geojson jsonb NOT NULL DEFAULT '{"type":"FeatureCollection","features":[]}'::jsonb,
 alerts_emitted int NOT NULL DEFAULT 0,
 model_sha256 text NOT NULL DEFAULT '',
 receipt_sha256 text NOT NULL DEFAULT '',
 created_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (split_part(scope_id,'/',3)='PUBLIC_EVIDENCE')
);
CREATE INDEX operational_solution_runs_latest ON operational_solution_runs(scope_id, solution_kind, created_at DESC);

CREATE TABLE maritime_sar_detections (
 id text PRIMARY KEY,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 run_id text NOT NULL REFERENCES operational_solution_runs(id) ON DELETE CASCADE,
 detection_key text NOT NULL,
 observed_at timestamptz NOT NULL,
 classification text NOT NULL,
 length_m double precision NOT NULL DEFAULT 0,
 gebco_elevation_m double precision NOT NULL DEFAULT 0,
 geom geometry(Point,4326) NOT NULL,
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
 CHECK (ST_IsValid(geom) AND ST_NDims(geom)=2),
 CHECK (split_part(scope_id,'/',3)='PUBLIC_EVIDENCE')
);
CREATE INDEX maritime_sar_detections_geom ON maritime_sar_detections USING gist(geom);
CREATE INDEX maritime_sar_detections_scope_time ON maritime_sar_detections(scope_id, observed_at DESC);

-- +goose StatementBegin
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['operational_solution_runs','maritime_sar_detections'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO emad_data',t);
  EXECUTE format('CREATE POLICY %I ON %I TO emad_data USING(scope_id=NULLIF(current_setting(''emad.scope_id'',true),'''')) WITH CHECK(scope_id=NULLIF(current_setting(''emad.scope_id'',true),''''))',t||'_scope',t);
 END LOOP;
END $$;
-- +goose StatementEnd

-- +goose Down
DROP TABLE IF EXISTS maritime_sar_detections;
DROP TABLE IF EXISTS operational_solution_runs;
