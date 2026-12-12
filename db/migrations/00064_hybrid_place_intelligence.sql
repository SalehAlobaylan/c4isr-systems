-- +goose Up
-- Hybrid Place Intelligence & Google Maps Platform Agent Tools Sidecar.
-- Strictly enforces:
--   1. Indefinite Google ID-only crosswalk (place_external_links) with zero Google content columns.
--   2. Per-analyst 2-year (<=730 days) single-owner RLS research threads & messages (SST §10.2.2).
--   3. Hard 30-day TTL isolated ephemeral cache (ephemeral_google_cache) for eval & raw aggregate counts.
--   4. Non-reversible EMAD "Customer Value" composite indices (area_composite_indices) with purge receipt.
--   5. Pre-flight per-SKU budget caps (google_sku_budgets).

-- 1. Permanent Google ID crosswalk (place_id / review_id ONLY).
CREATE TABLE place_external_links (
 id text NOT NULL,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 target_kind text NOT NULL CHECK (target_kind IN ('reference_feature','investigation','area')),
 target_id text NOT NULL CHECK (length(target_id) BETWEEN 1 AND 256),
 provider text NOT NULL DEFAULT 'google_maps' CHECK (provider = 'google_maps'),
 external_place_id text NOT NULL CHECK (length(external_place_id) BETWEEN 3 AND 256),
 external_review_id text NOT NULL DEFAULT '' CHECK (length(external_review_id) <= 256),
 resolved_via text NOT NULL CHECK (resolved_via IN ('resolve_names','resolve_maps_urls','aggregate','search')),
 created_by text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (id, scope_id),
 UNIQUE (scope_id, target_kind, target_id, provider, external_place_id)
);
CREATE INDEX place_external_links_target
 ON place_external_links (scope_id, target_kind, target_id, created_at DESC);

ALTER TABLE place_external_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE place_external_links FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON place_external_links TO emad_data;
CREATE POLICY place_external_links_scope ON place_external_links TO emad_data
 USING (scope_id = NULLIF(current_setting('emad.scope_id',true),''))
 WITH CHECK (scope_id = NULLIF(current_setting('emad.scope_id',true),''));

-- 2. Per-analyst 2-year research threads (Google Maps Platform SST §10.2.2).
CREATE TABLE google_research_threads (
 id text NOT NULL,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 investigation_id text NOT NULL DEFAULT '',
 area_id text NOT NULL DEFAULT '',
 author_principal_id text NOT NULL,
 title text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 PRIMARY KEY (id, scope_id),
 CHECK (expires_at > created_at AND expires_at <= created_at + interval '730 days')
);
CREATE INDEX google_research_threads_owner
 ON google_research_threads (scope_id, author_principal_id, updated_at DESC);
CREATE INDEX google_research_threads_expiry
 ON google_research_threads (expires_at);

ALTER TABLE google_research_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE google_research_threads FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON google_research_threads TO emad_data;
CREATE POLICY google_research_threads_owner_rls ON google_research_threads TO emad_data
 USING (
   scope_id = NULLIF(current_setting('emad.scope_id',true),'')
   AND author_principal_id = NULLIF(current_setting('emad.principal_id',true),'')
   AND expires_at > clock_timestamp()
 )
 WITH CHECK (
   scope_id = NULLIF(current_setting('emad.scope_id',true),'')
   AND author_principal_id = NULLIF(current_setting('emad.principal_id',true),'')
 );

-- 3. Per-analyst 2-year research messages + mandatory Google Maps source links.
CREATE TABLE google_research_messages (
 id text NOT NULL,
 thread_id text NOT NULL,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 author_principal_id text NOT NULL,
 role text NOT NULL CHECK (role IN ('user','assistant')),
 prompt_text text NOT NULL DEFAULT '',
 grounded_output_text text NOT NULL DEFAULT '',
 source_links_json jsonb NOT NULL DEFAULT '[]'::jsonb,
 tool_calls_json jsonb NOT NULL DEFAULT '[]'::jsonb,
 sku_breakdown_json jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 PRIMARY KEY (id, scope_id),
 FOREIGN KEY (thread_id, scope_id) REFERENCES google_research_threads (id, scope_id) ON DELETE CASCADE,
 CHECK (expires_at > created_at AND expires_at <= created_at + interval '730 days')
);
CREATE INDEX google_research_messages_thread
 ON google_research_messages (scope_id, thread_id, created_at ASC);
CREATE INDEX google_research_messages_expiry
 ON google_research_messages (expires_at);

ALTER TABLE google_research_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE google_research_messages FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON google_research_messages TO emad_data;
CREATE POLICY google_research_messages_owner_rls ON google_research_messages TO emad_data
 USING (
   scope_id = NULLIF(current_setting('emad.scope_id',true),'')
   AND author_principal_id = NULLIF(current_setting('emad.principal_id',true),'')
   AND expires_at > clock_timestamp()
 )
 WITH CHECK (
   scope_id = NULLIF(current_setting('emad.scope_id',true),'')
   AND author_principal_id = NULLIF(current_setting('emad.principal_id',true),'')
 );

-- 4. Hard 30-day TTL isolated ephemeral cache (eval / raw Places Aggregate counts / temp coords).
CREATE TABLE ephemeral_google_cache (
 id text NOT NULL,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 cache_kind text NOT NULL CHECK (cache_kind IN ('agent_eval','aggregate_poi_count','latlng_temp')),
 request_hash text NOT NULL,
 payload_json jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 purged_at timestamptz,
 PRIMARY KEY (id, scope_id),
 CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 days')
);
CREATE INDEX ephemeral_google_cache_pending_purge
 ON ephemeral_google_cache (expires_at) WHERE purged_at IS NULL;
CREATE INDEX ephemeral_google_cache_lookup
 ON ephemeral_google_cache (scope_id, cache_kind, request_hash, created_at DESC);

ALTER TABLE ephemeral_google_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE ephemeral_google_cache FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON ephemeral_google_cache TO emad_data;
CREATE POLICY ephemeral_google_cache_scope ON ephemeral_google_cache TO emad_data
 USING (
   scope_id = NULLIF(current_setting('emad.scope_id',true),'')
   AND expires_at > clock_timestamp()
   AND purged_at IS NULL
 )
 WITH CHECK (
   scope_id = NULLIF(current_setting('emad.scope_id',true),'')
 );

-- 5. Permanent non-reversible EMAD "Customer Value" composite indices.
CREATE TABLE area_composite_indices (
 id text NOT NULL,
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 cell_id text NOT NULL,
 area_label text NOT NULL DEFAULT '',
 geom geometry(Polygon, 4326) NOT NULL,
 profile_version text NOT NULL,
 formula_version text NOT NULL,
 composite_score double precision NOT NULL CHECK (composite_score >= 0 AND composite_score <= 100),
 activity_band text NOT NULL CHECK (activity_band IN ('low','moderate','high','very_high')),
 open_input_digests_json jsonb NOT NULL DEFAULT '{}'::jsonb,
 open_metrics_json jsonb NOT NULL DEFAULT '{}'::jsonb,
 raw_count_cache_id text NOT NULL DEFAULT '',
 raw_count_purged_at timestamptz,
 created_by text NOT NULL,
 computed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (id, scope_id)
);
CREATE INDEX area_composite_indices_geom ON area_composite_indices USING GIST (geom);
CREATE INDEX area_composite_indices_cell
 ON area_composite_indices (scope_id, cell_id, computed_at DESC);

ALTER TABLE area_composite_indices ENABLE ROW LEVEL SECURITY;
ALTER TABLE area_composite_indices FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON area_composite_indices TO emad_data;
CREATE POLICY area_composite_indices_scope ON area_composite_indices TO emad_data
 USING (scope_id = NULLIF(current_setting('emad.scope_id',true),''))
 WITH CHECK (scope_id = NULLIF(current_setting('emad.scope_id',true),''));

-- 6. Transactional per-SKU daily & monthly budget caps.
CREATE TABLE google_sku_budgets (
 group_key text NOT NULL,
 sku text NOT NULL CHECK (sku IN ('MAPS_GROUNDING_ESSENTIALS','MAPS_GROUNDING_PRO','PLACES_AGGREGATE_PRO','RESOLUTION_FREE')),
 period_month text NOT NULL,
 period_day text NOT NULL,
 monthly_spent_calls bigint NOT NULL DEFAULT 0 CHECK (monthly_spent_calls >= 0),
 daily_spent_calls bigint NOT NULL DEFAULT 0 CHECK (daily_spent_calls >= 0),
 monthly_cap_calls bigint NOT NULL CHECK (monthly_cap_calls >= 0),
 daily_cap_calls bigint NOT NULL CHECK (daily_cap_calls >= 0),
 monthly_free_cap bigint NOT NULL DEFAULT 0 CHECK (monthly_free_cap >= 0),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (group_key, sku)
);
GRANT SELECT, INSERT, UPDATE ON google_sku_budgets TO emad_data;

-- 7. Background purge function (runs across all scopes under table-owner privileges).
-- +goose StatementBegin
CREATE FUNCTION emad_purge_expired_google_context()
RETURNS TABLE(purged_cache bigint, purged_messages bigint, purged_threads bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public SET row_security = off AS $$
DECLARE
  v_cache bigint := 0;
  v_msgs bigint := 0;
  v_threads bigint := 0;
BEGIN
  WITH deleted_cache AS (
    DELETE FROM public.ephemeral_google_cache
     WHERE expires_at <= clock_timestamp() OR purged_at IS NOT NULL
    RETURNING id, scope_id
  ),
  stamped AS (
    UPDATE public.area_composite_indices aci
       SET raw_count_purged_at = COALESCE(aci.raw_count_purged_at, clock_timestamp())
      FROM deleted_cache dc
     WHERE aci.scope_id = dc.scope_id
       AND aci.raw_count_cache_id = dc.id
       AND aci.raw_count_purged_at IS NULL
  )
  SELECT count(*) INTO v_cache FROM deleted_cache;

  DELETE FROM public.google_research_messages
   WHERE expires_at <= clock_timestamp();
  GET DIAGNOSTICS v_msgs = ROW_COUNT;

  DELETE FROM public.google_research_threads
   WHERE expires_at <= clock_timestamp();
  GET DIAGNOSTICS v_threads = ROW_COUNT;

  RETURN QUERY SELECT v_cache, v_msgs, v_threads;
END;
$$;
-- +goose StatementEnd
REVOKE ALL ON FUNCTION emad_purge_expired_google_context() FROM PUBLIC;

-- +goose Down
DROP FUNCTION IF EXISTS emad_purge_expired_google_context();
DROP TABLE IF EXISTS google_sku_budgets;
DROP TABLE IF EXISTS area_composite_indices;
DROP TABLE IF EXISTS ephemeral_google_cache;
DROP TABLE IF EXISTS google_research_messages;
DROP TABLE IF EXISTS google_research_threads;
DROP TABLE IF EXISTS place_external_links;
