-- +goose Up
-- Wave 3: Standing & swath-armed AIS watchboxes, explicit AIS stream coverage-gap ledger,
-- and cross-domain Air/Sea GNSS navigation-degradation cells.

CREATE TABLE ais_watchboxes (
 id text PRIMARY KEY,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 source_id text NOT NULL,
 name text NOT NULL,
 mode text NOT NULL CHECK(mode IN('keyframe_60s','swath_burst_raw')),
 retention_days int NOT NULL DEFAULT 7 CHECK(retention_days BETWEEN 1 AND 30),
 active boolean NOT NULL DEFAULT true,
 geometry geometry(Polygon,4326) NOT NULL,
 created_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(ST_IsValid(geometry) AND ST_NDims(geometry)=2),
 CHECK(split_part(scope_id,'/',3)='PUBLIC_EVIDENCE')
);
CREATE INDEX ais_watchboxes_geom ON ais_watchboxes USING gist(geometry);

CREATE TABLE ais_coverage_windows (
 id text PRIMARY KEY,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 watchbox_id text NOT NULL REFERENCES ais_watchboxes(id),
 source_id text NOT NULL,
 mode text NOT NULL CHECK(mode IN('keyframe_60s','swath_burst_raw')),
 connected_from timestamptz NOT NULL,
 connected_to timestamptz NOT NULL,
 frame_count bigint NOT NULL DEFAULT 0,
 disconnect_reason text NOT NULL DEFAULT '',
 CHECK(connected_to>=connected_from),
 CHECK(split_part(scope_id,'/',3)='PUBLIC_EVIDENCE')
);
CREATE INDEX ais_coverage_windows_lookup ON ais_coverage_windows(scope_id,watchbox_id,connected_from DESC,connected_to DESC);

CREATE TABLE gnss_degradation_cells (
 id text PRIMARY KEY,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 cell_key text NOT NULL,
 window_from timestamptz NOT NULL,
 window_to timestamptz NOT NULL,
 air_degraded_count int NOT NULL DEFAULT 0,
 air_total_count int NOT NULL DEFAULT 0,
 sea_spoof_count int NOT NULL DEFAULT 0,
 sar_ghost_count int NOT NULL DEFAULT 0,
 classification text NOT NULL CHECK(classification IN('confirmed_multi_domain','single_domain_anomaly','unobserved')),
 geometry geometry(Polygon,4326) NOT NULL,
 document jsonb NOT NULL DEFAULT '{}'::jsonb,
 CHECK(window_to>=window_from),
 CHECK(split_part(scope_id,'/',3)='PUBLIC_EVIDENCE')
);
CREATE INDEX gnss_degradation_cells_geom ON gnss_degradation_cells USING gist(geometry);
CREATE INDEX gnss_degradation_cells_window ON gnss_degradation_cells(scope_id,window_from DESC,classification);

-- +goose StatementBegin
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['ais_watchboxes','ais_coverage_windows','gnss_degradation_cells'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I TO emad_data',t);
  EXECUTE format('CREATE POLICY %I ON %I TO emad_data USING(scope_id=NULLIF(current_setting(''emad.scope_id'',true),'''')) WITH CHECK(scope_id=NULLIF(current_setting(''emad.scope_id'',true),''''))',t||'_scope',t);
 END LOOP;
END $$;
-- +goose StatementEnd

-- +goose Down
DROP TABLE IF EXISTS gnss_degradation_cells;
DROP TABLE IF EXISTS ais_coverage_windows;
DROP TABLE IF EXISTS ais_watchboxes;
