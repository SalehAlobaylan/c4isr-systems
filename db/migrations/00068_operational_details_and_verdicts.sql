-- +goose Up
-- Wave 6: Persist full operational_solution_runs details jsonb across reloads
-- and add road_inspector_verdicts table for separated field_inspector_verdict
-- records (distinct from municipal_report and satellite_indicator).

ALTER TABLE operational_solution_runs
 ADD COLUMN IF NOT EXISTS details jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS road_inspector_verdicts (
 id text PRIMARY KEY,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 corridor text NOT NULL,
 segment_id text NOT NULL,
 verdict text NOT NULL CHECK (verdict IN ('pending_field_inspection','under_inspection','confirmed_closed','cleared_reopened')),
 notes text NOT NULL DEFAULT '',
 inspector_id text NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK (split_part(scope_id,'/',3)='PUBLIC_EVIDENCE')
);
CREATE INDEX IF NOT EXISTS road_inspector_verdicts_latest
 ON road_inspector_verdicts(scope_id, corridor, segment_id, recorded_at DESC);

-- +goose StatementBegin
DO $$ BEGIN
 ALTER TABLE road_inspector_verdicts ENABLE ROW LEVEL SECURITY;
 ALTER TABLE road_inspector_verdicts FORCE ROW LEVEL SECURITY;
 GRANT SELECT,INSERT,UPDATE,DELETE ON road_inspector_verdicts TO emad_data;
 IF NOT EXISTS (
  SELECT 1 FROM pg_policies WHERE tablename = 'road_inspector_verdicts' AND policyname = 'road_inspector_verdicts_scope'
 ) THEN
  CREATE POLICY road_inspector_verdicts_scope ON road_inspector_verdicts TO emad_data
   USING (scope_id = NULLIF(current_setting('emad.scope_id',true),''))
   WITH CHECK (scope_id = NULLIF(current_setting('emad.scope_id',true),''));
 END IF;
END $$;
-- +goose StatementEnd

-- +goose Down
DROP TABLE IF EXISTS road_inspector_verdicts;
ALTER TABLE operational_solution_runs DROP COLUMN IF EXISTS details;
