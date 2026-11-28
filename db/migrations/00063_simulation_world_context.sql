-- +goose Up
-- Pinned World-Context snapshots and run-level real-world provenance columns
-- for the EMAD World-Context & Live-Virtual-Constructive (LVC) Simulation Bridge.
CREATE TABLE simulation_world_snapshots (
 id text NOT NULL,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 environment_id text NOT NULL,
 title text NOT NULL DEFAULT '',
 mode text NOT NULL CHECK(mode IN('synthetic_baseline','frozen_snapshot','historical_time_machine','live_lvc_stream')),
 temporal_lens text NOT NULL DEFAULT 'latest' CHECK(temporal_lens IN('latest','known_at','effective_at')),
 window_from timestamptz,
 window_to timestamptz,
 as_of timestamptz,
 content_sha256 text NOT NULL DEFAULT '',
 summary jsonb NOT NULL DEFAULT '{}'::jsonb,
 bundle_blob_key text NOT NULL DEFAULT '',
 bundle_inline jsonb,
 created_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(id,scope_id)
);
CREATE INDEX simulation_world_snapshots_env
 ON simulation_world_snapshots(scope_id,environment_id,created_at DESC);

ALTER TABLE simulation_world_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE simulation_world_snapshots FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE ON simulation_world_snapshots TO emad_data;
CREATE POLICY sim_world_snapshots_scope ON simulation_world_snapshots TO emad_data
 USING(scope_id=NULLIF(current_setting('emad.scope_id',true),''))
 WITH CHECK(scope_id=NULLIF(current_setting('emad.scope_id',true),''));

ALTER TABLE simulation_platform_runs
 ADD COLUMN IF NOT EXISTS world_context_mode text NOT NULL DEFAULT 'synthetic_baseline',
 ADD COLUMN IF NOT EXISTS world_context_sha256 text NOT NULL DEFAULT '',
 ADD COLUMN IF NOT EXISTS world_context_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
 ADD COLUMN IF NOT EXISTS world_context_blob_key text NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE simulation_platform_runs
 DROP COLUMN IF EXISTS world_context_blob_key,
 DROP COLUMN IF EXISTS world_context_summary,
 DROP COLUMN IF EXISTS world_context_sha256,
 DROP COLUMN IF EXISTS world_context_mode;

DROP TABLE IF EXISTS simulation_world_snapshots;
