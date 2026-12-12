# Hybrid Place Intelligence & Google Maps Agent Tools Plan

**Status:** Implemented · December 2026  
**Scope Alignment:** [EMAD_CURRENT_SCOPE.md](../EMAD_CURRENT_SCOPE.md) · [EMAD_FINAL_DATA_STRATEGY_v2.md](../EMAD_FINAL_DATA_STRATEGY_v2.md) · [Google Context Compliance]( ../docs/implementation/GOOGLE_CONTEXT_COMPLIANCE.md)

## Overview

EMAD delivers a three-layer **Hybrid Place Intelligence** architecture combining permanently owned open POI foundations (zero licensing risk, full PostGIS spatial SQL, MapLibre plotting, offline `ScenarioContextPackage` eligibility) with a strictly isolated, feature-flagged **Google Maps Platform Agent Tools** sidecar (`C4ISR_GOOGLE_CONTEXT_ENABLED=false` by default).

```text
Layer 1 — Owned Permanent POI Foundation ($0, Storable & Offline)
  Overture Maps Places (CDLA-Permissive-2.0 / Apache-2.0 / CC0-1.0)
  + Foursquare OS Places (Apache-2.0) + OSM/Geofabrik + Desert Maps + GEOSA
  -> scripts/data/prepare_open_places.py -> internal/reference (PostGIS)

Layer 2 — Permanent Google ID Crosswalk ($0 Unlimited, Indefinite Storage)
  Maps Experience Agent Tools resolve_names / resolve_maps_urls (600 QPM, 20/batch)
  -> place_external_links (stores ONLY external_place_id / external_review_id)

Layer 3 — Feature-Flagged Live Google Intelligence Sidecar (internal/googlecontext)
  1. Maps Experience Agent Tools REST (mapstools.googleapis.com/v1:*)
     - search_places (Essentials $7/1k, Pro $14/1k), compute_routes, search_along_route
     - lookup_weather blocked by default (avoid 46.7x markup vs METAR / Weather API)
     - Per-analyst 2-year research chat history (RLS-enforced to author_principal_id)
     - 30-day hard-TTL ephemeral_google_cache (auto-purged, non-exportable)
  2. Places Aggregate API (areainsights.googleapis.com/v1:computeInsights, 5k free / $10/1k)
     - Raw POI counts cached <=30d in ephemeral_google_cache, deleted immediately after
       computing non-reversible EMAD "Customer Value" composite indices (area_composite_indices)
  3. Places UI Kit Side Drawer alongside MapLibre (Clause 16.1, $0 via 10-min contentToken)
     - Lazy-loaded Google Maps JS only when enabled & opened
     - Mandatory "Google Maps" (translate="no") attribution links
     - Clean-Room Assessment launcher (zero Google fields copied into assessments)
```

## Schema & Isolation Guarantees (`db/migrations/00064_hybrid_place_intelligence.sql`)

| Table | Purpose | Retention & Enforcement |
| :--- | :--- | :--- |
| `place_external_links` | Permanent `place_id` / `review_id` crosswalk | Indefinite; physically has **no** columns for Google names, ratings, reviews, or coordinates |
| `google_research_threads` | Per-analyst investigation chat containers | `CHECK (expires_at <= created_at + interval '730 days')` + single-owner RLS (`author_principal_id`) |
| `google_research_messages` | Grounded Q&A turns + mandatory `source_links_json` | `CHECK (expires_at <= created_at + interval '730 days')` + single-owner RLS |
| `ephemeral_google_cache` | Eval cache & temporary raw Places Aggregate counts | `CHECK (expires_at <= created_at + interval '30 days')` + restrictive unexpired RLS + auto-purge |
| `area_composite_indices` | Permanent non-reversible EMAD `Customer Value` scores | `0..100` score + activity band + open input digests + `raw_count_purged_at` receipt; no raw Google count column |
| `google_sku_budgets` | Pre-flight advisory-locked daily/monthly SKU caps | Blocks upstream I/O before free/configured caps are exceeded |

Automated cleanup runs via `emad_purge_expired_google_context()` (`SECURITY DEFINER`) invoked by `internal/googlecontext/purger.go`.

## Cost Envelope & Default Guardrails

| SKU | Free Cap / Mo | Paid Base Rate | Default Hard Cap |
| :--- | :--- | :--- | :--- |
| `MAPS_GROUNDING_ESSENTIALS` (`8CD0-1602-5324`) | 10,000 | $7.00 / 1k | 9,500 / mo (500 / day) |
| `MAPS_GROUNDING_PRO` (`9A04-4753-07E4`) | 5,000 | $14.00 / 1k | 4,500 / mo (250 / day) |
| `PLACES_AGGREGATE_PRO` | 5,000 | $10.00 / 1k | 4,500 / mo (250 / day) |
| `RESOLUTION_FREE` (`635D-A9DD-C520`) | Unlimited | $0.00 | Unlimited (600 QPM) |
| `Places UI Kit` via `contentToken` (10-min TTL) | Included | $0.00 | Included |

- **Default Pilot Cost:** **$0.00 / month (0 SAR)** because default monthly caps sit strictly inside Google's free tiers.
- **Weather Protection:** `C4ISR_GOOGLE_ALLOW_WEATHER_TOOL=false` blocks `lookup_weather` ($7/1k) in favor of EMAD's free METAR ingestion (`internal/publicingest/metar.go`).

## Delivery Phases

1. **Phase 1 — Open Places Foundation (`scripts/data/`):** `prepare_open_places.py`, `benchmark_riyadh_places.py`, and `test_open_places.py` for Overture Maps Places & Foursquare OS Places normalized to `internal/reference/geography.go` constraints (`<=5,000` features, `<=8 MiB`, WGS84 Point, UTF-8 name `<=200` bytes).
2. **Phase 2 — Database Migration & Purger:** `db/migrations/00064_hybrid_place_intelligence.sql` + `internal/googlecontext/purger.go` + `internal/integration/google_compliance_test.go`.
3. **Phase 3 — Go Google Context Sidecar:** `internal/platform/config/config.go` (`C4ISR_GOOGLE_*`), `internal/googlecontext/` (`client.go`, `budget.go`, `repository.go`, `composite.go`, `service.go`, `http.go`), and `internal/app/app.go` wiring.
4. **Phase 4 — Bilingual Area Intelligence Copilot:** `internal/googlecontext/copilot.go` with deterministic bilingual planner and zero-retention external LLM support (`C4ISR_COPILOT_LLM_ZERO_RETENTION_ATTESTED=true`).
5. **Phase 5 — Operator UI (`apps/operator-ui`):** `googleContextClient.ts`, `PlacesUIKitCard.tsx`, `GoogleContextDrawer.tsx`, `LayerCatalog.ts`, `MapRail.tsx`, `SelectionPeekCard.tsx`, `PublicAtlasWorkspace.tsx`, Vitest & Playwright specs.
6. **Phase 6 — Verification & Compliance Package:** Unit, integration, typecheck, production build, and [GOOGLE_CONTEXT_COMPLIANCE.md](../docs/implementation/GOOGLE_CONTEXT_COMPLIANCE.md).
