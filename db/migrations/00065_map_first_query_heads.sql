-- +goose Up
-- Wave 0 MAP-6 query head tables and search indexes.
-- Maintains per-scope latest heads for public_context_records and geographic_regions
-- so hot read paths avoid full-table DISTINCT ON sorts and pre-LIMIT polygon serialization.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Head table for public_context_records (note: index public_context_current already exists from 00033).
CREATE TABLE public_context_heads (
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 source_id text NOT NULL,
 kind text NOT NULL CHECK(kind IN('WEATHER','REPORT')),
 record_key text NOT NULL,
 evidence_id text NOT NULL,
 valid_from timestamptz NOT NULL,
 valid_to timestamptz NOT NULL,
 revision_at timestamptz NOT NULL,
 known_at timestamptz NOT NULL,
 position geometry(Point,4326) NOT NULL,
 PRIMARY KEY(scope_id,source_id,record_key),
 FOREIGN KEY(evidence_id,source_id,scope_id) REFERENCES public_evidence(id,source_id,scope_id),
 CHECK(valid_to>=valid_from),
 CHECK(split_part(scope_id,'/',3)='PUBLIC_EVIDENCE')
);
CREATE INDEX public_context_heads_kind_valid ON public_context_heads(scope_id,kind,valid_from DESC,evidence_id DESC);
CREATE INDEX public_context_heads_position ON public_context_heads USING gist(position);
CREATE INDEX public_context_records_kind_latest_desc ON public_context_records(scope_id,kind,source_id,record_key,revision_at DESC,known_at DESC,evidence_id DESC);

ALTER TABLE public_context_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public_context_heads FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE ON public_context_heads TO emad_data;
CREATE POLICY public_context_heads_scope ON public_context_heads TO emad_data
 USING(scope_id=NULLIF(current_setting('emad.scope_id',true),''))
 WITH CHECK(scope_id=NULLIF(current_setting('emad.scope_id',true),''));
CREATE POLICY public_context_heads_source ON public_context_heads AS RESTRICTIVE TO emad_data
 USING(COALESCE(current_setting('emad.source_ids',true),'null') IN ('null','[]') OR source_id IN(SELECT jsonb_array_elements_text(current_setting('emad.source_ids',true)::jsonb)))
 WITH CHECK(COALESCE(current_setting('emad.source_ids',true),'null') IN ('null','[]') OR source_id IN(SELECT jsonb_array_elements_text(current_setting('emad.source_ids',true)::jsonb)));

-- Backfill existing context records into public_context_heads.
INSERT INTO public_context_heads(scope_id,source_id,kind,record_key,evidence_id,valid_from,valid_to,revision_at,known_at,position)
SELECT DISTINCT ON(scope_id,source_id,record_key)
 scope_id,source_id,kind,record_key,evidence_id,valid_from,valid_to,revision_at,known_at,position
FROM public_context_records
ORDER BY scope_id,source_id,record_key,revision_at DESC,known_at DESC,evidence_id DESC
ON CONFLICT(scope_id,source_id,record_key) DO NOTHING;

-- +goose StatementBegin
CREATE FUNCTION emad_sync_public_context_heads() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO public_context_heads(scope_id,source_id,kind,record_key,evidence_id,valid_from,valid_to,revision_at,known_at,position)
 VALUES(NEW.scope_id,NEW.source_id,NEW.kind,NEW.record_key,NEW.evidence_id,NEW.valid_from,NEW.valid_to,NEW.revision_at,NEW.known_at,NEW.position)
 ON CONFLICT(scope_id,source_id,record_key) DO UPDATE SET
  kind=EXCLUDED.kind,
  evidence_id=EXCLUDED.evidence_id,
  valid_from=EXCLUDED.valid_from,
  valid_to=EXCLUDED.valid_to,
  revision_at=EXCLUDED.revision_at,
  known_at=EXCLUDED.known_at,
  position=EXCLUDED.position
 WHERE (EXCLUDED.revision_at,EXCLUDED.known_at,EXCLUDED.evidence_id) > (public_context_heads.revision_at,public_context_heads.known_at,public_context_heads.evidence_id);
 RETURN NEW;
END $$;
-- +goose StatementEnd

CREATE TRIGGER public_context_records_sync_heads
 AFTER INSERT ON public_context_records
 FOR EACH ROW EXECUTE FUNCTION emad_sync_public_context_heads();

-- 2. Head table for geographic_regions discovery + trigram/kind-name indexes.
CREATE TABLE geographic_region_current (
 scope_id text NOT NULL DEFAULT NULLIF(current_setting('emad.scope_id',true),''),
 source_id text NOT NULL,
 region_key text NOT NULL,
 region_id text NOT NULL,
 edition_id text NOT NULL,
 release_id text,
 admitted_at timestamptz NOT NULL,
 PRIMARY KEY(scope_id,source_id,region_key),
 UNIQUE(region_id,scope_id),
 FOREIGN KEY(region_id,scope_id) REFERENCES geographic_regions(id,scope_id)
);
CREATE INDEX geographic_region_current_region ON geographic_region_current(scope_id,region_id);

ALTER TABLE geographic_region_current ENABLE ROW LEVEL SECURITY;
ALTER TABLE geographic_region_current FORCE ROW LEVEL SECURITY;
GRANT SELECT,INSERT,UPDATE,DELETE ON geographic_region_current TO emad_data;
CREATE POLICY geographic_region_current_scope ON geographic_region_current TO emad_data
 USING(scope_id=NULLIF(current_setting('emad.scope_id',true),''))
 WITH CHECK(scope_id=NULLIF(current_setting('emad.scope_id',true),''));
CREATE POLICY geographic_region_current_source ON geographic_region_current AS RESTRICTIVE TO emad_data
 USING(COALESCE(current_setting('emad.source_ids',true),'null') IN ('null','[]') OR source_id IN(SELECT jsonb_array_elements_text(current_setting('emad.source_ids',true)::jsonb)))
 WITH CHECK(COALESCE(current_setting('emad.source_ids',true),'null') IN ('null','[]') OR source_id IN(SELECT jsonb_array_elements_text(current_setting('emad.source_ids',true)::jsonb)));

-- Backfill existing geographic_regions into geographic_region_current.
INSERT INTO geographic_region_current(scope_id,source_id,region_key,region_id,edition_id,release_id,admitted_at)
SELECT DISTINCT ON(g.scope_id,g.source_id,g.region_key)
 g.scope_id,g.source_id,g.region_key,g.id,g.edition_id,h.release_id,COALESCE((e.document->>'admittedAt')::timestamptz,to_timestamp(0))
FROM geographic_regions g
JOIN geographic_editions e ON e.id=g.edition_id AND e.scope_id=g.scope_id
LEFT JOIN geographic_release_heads h ON h.source_id=g.source_id AND h.scope_id=g.scope_id
WHERE (h.release_id IS NULL AND NOT COALESCE((e.document->>'staged')::boolean,false))
   OR EXISTS(SELECT 1 FROM geographic_release_editions re WHERE re.release_id=h.release_id AND re.edition_id=g.edition_id AND re.scope_id=g.scope_id)
ORDER BY g.scope_id,g.source_id,g.region_key,COALESCE((e.document->>'admittedAt')::timestamptz,to_timestamp(0)) DESC,g.id DESC
ON CONFLICT(scope_id,source_id,region_key) DO NOTHING;

-- +goose StatementBegin
CREATE FUNCTION emad_sync_geographic_region_current_on_region() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 v_release text;
 v_admitted timestamptz;
 v_staged boolean;
BEGIN
 SELECT h.release_id INTO v_release
 FROM geographic_release_heads h
 WHERE h.scope_id=NEW.scope_id AND h.source_id=NEW.source_id;

 SELECT COALESCE((e.document->>'admittedAt')::timestamptz,to_timestamp(0)),
        COALESCE((e.document->>'staged')::boolean,false)
 INTO v_admitted,v_staged
 FROM geographic_editions e
 WHERE e.id=NEW.edition_id AND e.scope_id=NEW.scope_id;

 IF v_release IS NULL THEN
  IF v_staged THEN
   RETURN NEW;
  END IF;
 ELSE
  IF NOT EXISTS(SELECT 1 FROM geographic_release_editions re WHERE re.release_id=v_release AND re.edition_id=NEW.edition_id AND re.scope_id=NEW.scope_id) THEN
   RETURN NEW;
  END IF;
 END IF;

 INSERT INTO geographic_region_current(scope_id,source_id,region_key,region_id,edition_id,release_id,admitted_at)
 VALUES(NEW.scope_id,NEW.source_id,NEW.region_key,NEW.id,NEW.edition_id,v_release,COALESCE(v_admitted,to_timestamp(0)))
 ON CONFLICT(scope_id,source_id,region_key) DO UPDATE SET
  region_id=EXCLUDED.region_id,
  edition_id=EXCLUDED.edition_id,
  release_id=EXCLUDED.release_id,
  admitted_at=EXCLUDED.admitted_at
 WHERE (EXCLUDED.admitted_at,EXCLUDED.region_id) > (geographic_region_current.admitted_at,geographic_region_current.region_id)
    OR geographic_region_current.release_id IS DISTINCT FROM EXCLUDED.release_id;
 RETURN NEW;
END $$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE FUNCTION emad_sync_geographic_region_current_on_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM geographic_region_current
 WHERE scope_id=NEW.scope_id AND source_id=NEW.source_id;

 INSERT INTO geographic_region_current(scope_id,source_id,region_key,region_id,edition_id,release_id,admitted_at)
 SELECT DISTINCT ON(g.region_key)
  g.scope_id,g.source_id,g.region_key,g.id,g.edition_id,NEW.release_id,COALESCE((e.document->>'admittedAt')::timestamptz,to_timestamp(0))
 FROM geographic_regions g
 JOIN geographic_editions e ON e.id=g.edition_id AND e.scope_id=g.scope_id
 JOIN geographic_release_editions re ON re.release_id=NEW.release_id AND re.edition_id=g.edition_id AND re.scope_id=g.scope_id
 WHERE g.scope_id=NEW.scope_id AND g.source_id=NEW.source_id
 ORDER BY g.region_key,COALESCE((e.document->>'admittedAt')::timestamptz,to_timestamp(0)) DESC,g.id DESC;
 RETURN NEW;
END $$;
-- +goose StatementEnd

CREATE TRIGGER geographic_regions_sync_current
 AFTER INSERT ON geographic_regions
 FOR EACH ROW EXECUTE FUNCTION emad_sync_geographic_region_current_on_region();

CREATE TRIGGER geographic_release_heads_sync_current
 AFTER INSERT OR UPDATE ON geographic_release_heads
 FOR EACH ROW EXECUTE FUNCTION emad_sync_geographic_region_current_on_release();

-- 3. Search indexes for geographic_regions & public_event_current lookup.
-- Schema-qualify public.emad_geographic_search so expression index builds and pg_restore
-- succeed under PostgreSQL's restricted search_path.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.emad_geographic_search_ar_v1(value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT public.emad_geographic_search(translate(normalize(value, NFC),
   U&'\0623\0625\0622\0671\0640\064B\064C\064D\064E\064F\0650\0651\0652\0670',
   U&'\0627\0627\0627\0627'))
$$;
-- +goose StatementEnd
CREATE INDEX geographic_regions_search_trgm ON geographic_regions USING gin(public.emad_geographic_search_ar_v1(name || ' ' || aliases) gin_trgm_ops);
CREATE INDEX geographic_regions_kind_name ON geographic_regions(scope_id,kind,name,id);
CREATE INDEX public_event_current_evidence ON public_event_current(scope_id,evidence_id);

-- +goose Down
DROP INDEX IF EXISTS public_event_current_evidence;
DROP INDEX IF EXISTS geographic_regions_kind_name;
DROP INDEX IF EXISTS geographic_regions_search_trgm;
DROP TRIGGER IF EXISTS geographic_release_heads_sync_current ON geographic_release_heads;
DROP TRIGGER IF EXISTS geographic_regions_sync_current ON geographic_regions;
DROP FUNCTION IF EXISTS emad_sync_geographic_region_current_on_release();
DROP FUNCTION IF EXISTS emad_sync_geographic_region_current_on_region();
DROP TABLE IF EXISTS geographic_region_current;
DROP TRIGGER IF EXISTS public_context_records_sync_heads ON public_context_records;
DROP FUNCTION IF EXISTS emad_sync_public_context_heads();
DROP INDEX IF EXISTS public_context_records_kind_latest_desc;
DROP TABLE IF EXISTS public_context_heads;
