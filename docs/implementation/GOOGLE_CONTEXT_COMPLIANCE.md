# Google Context Sidecar — Compliance & Governance Posture

This document records the technical guardrails, database invariants, legal sign-off items, and explicit red lines governing EMAD's optional Google Maps Platform Agent Tools sidecar (`internal/googlecontext`).

## 1. Green Zone — Code- & Database-Enforced Guarantees

Every policy requirement below is enforced mechanically in PostgreSQL (`db/migrations/00064_hybrid_place_intelligence.sql`), Go (`internal/googlecontext`), or React (`apps/operator-ui`):

1. **`place_id` / `review_id`-Only Crosswalk (`place_external_links`):**
   - Stores only `external_place_id` and optional `external_review_id` (indefinite Google ID caching exemption).
   - Physically omits columns for Google place names, addresses, coordinates, ratings, or review text.
2. **Hard 30-Day TTL Cache (`ephemeral_google_cache`):**
   - `CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 days')` rejects any longer retention at the database level.
   - Restrictive RLS hides expired or purged rows immediately; `emad_purge_expired_google_context()` permanently deletes them on a 15-minute schedule.
   - Completely isolated from `PUBLIC_EVIDENCE`, `reference_features`, `context_packages`, and `place_handoff.go`.
3. **Per-Analyst 2-Year Chat History (`google_research_threads`, `google_research_messages`):**
   - Aligns with Google Maps Platform Service Specific Terms §10.2.2 (up to 2 years in an End User's chat history).
   - `CHECK (expires_at > created_at AND expires_at <= created_at + interval '730 days')`.
   - Row-Level Security (`TO emad_data`) restricts reads/writes strictly to `author_principal_id = current_setting('emad.principal_id', true)` and `expires_at > clock_timestamp()`.
4. **Non-Reversible `Customer Value` Composite Indices (`area_composite_indices`):**
   - Combines temporary `Places Aggregate API` counts with owned Layer-1 open GIS metrics (Overture, Foursquare OS, OSM, WorldCover, GHS-OBAT) via a non-invertible weighted formula (`emad.composite-activity.v1`, >=55% open-data weight, quantized activity band).
   - Raw Google POI counts are staged temporarily in `ephemeral_google_cache`, never stored in `area_composite_indices`, and purged immediately after calculation (`raw_count_purged_at` recorded).
   - Prohibited for individual housing, credit, employment, or insurance scoring.
5. **MapLibre Compatibility via Places UI Kit Clause 16.1:**
   - Service Specific Terms Clause 16.1 explicitly overrides "No Use With Non-Google Maps" for **Places UI Kit**.
   - `PlacesUIKitCard.tsx` renders official Google Places UI Kit elements exclusively in the side drawer using the transient 10-minute `contentToken` ($0 UI cost) and **never** plots raw Google coordinates onto EMAD's MapLibre canvas.
   - `maps.googleapis.com` is strictly lazy-loaded only when `C4ISR_GOOGLE_CONTEXT_ENABLED=true`, a live Maps JS key is configured, and the analyst opens the sidecar drawer (zero external network requests in offline or default views).
6. **Mandatory Attribution & Zero-Training LLM Gate:**
   - Every Grounded Output displays `"Google Maps"` (`translate="no"`, Roboto/sans-serif, weight 400, 13px, >=4.5:1 contrast) and clickable `placeUrl` / `reviewsUrl` links immediately following the output.
   - `Config.Validate()` refuses startup if an external Copilot LLM provider is enabled with `C4ISR_GOOGLE_CONTEXT_ENABLED=true` unless `C4ISR_COPILOT_LLM_ZERO_RETENTION_ATTESTED=true`.
7. **Cost & Tool Guardrails:**
   - `lookup_weather` is blocked unless `C4ISR_GOOGLE_ALLOW_WEATHER_TOOL=true` (avoiding the 46.7x markup over direct Weather API / free METAR).
   - Pre-flight advisory-locked `google_sku_budgets` caps default inside Google's monthly free allowances (`9,500` Essentials, `4,500` Pro, `4,500` Aggregate).
   - Copilot tool loops are hard-capped by `C4ISR_GOOGLE_MAX_TOOLS_PER_PROMPT` (default `4`).

## 2. Amber Zone — Explicit Legal / Account Sign-Off Checklist

Before enabling any of the following in a commercial, enterprise, or government deployment, obtain written legal or Google Cloud Account Executive confirmation:

- [ ] **Team-Shared Chat History:** Currently disabled by DB RLS (strictly single-owner `author_principal_id`). Do not relax RLS to share cached Grounded Output across multiple analysts without written Google approval.
- [ ] **MapLibre Choropleth Overlay for `Customer Value`:** Gated off by default (`C4ISR_GOOGLE_COMPOSITE_MAP_OVERLAY=false`). Confirm with Google legal/AE whether displaying multi-source composite hex scores on MapLibre is acceptable; if declined, keep the flag `false` permanently and render `Customer Value` solely in side-panel scorecards.
- [ ] **High-Risk / Defense Deployments (ToS §3.2.1):** EMAD's current scope is Public Context & Intelligence (no live tactical C2, weapon control, emergency dispatch, or autonomous navigation). Any operational defense, emergency-dispatch, or ITAR deployment **must** set `C4ISR_GOOGLE_CONTEXT_ENABLED=false` and run exclusively on Layer-1 owned open datasets (Overture, Foursquare OS, OSM, Desert Maps, Copernicus, GEOSA).

## 3. Red Lines — Explicitly Prohibited (Blocked by Architecture)

- Extracting or parsing Google place names, addresses, coordinates, ratings, reviews, or routes from Grounded Output into PostGIS tables (§10.3.1).
- LLM paraphrasing/rewriting of Google Maps Content for permanent storage.
- Plotting raw Google coordinates, polylines, or pins onto EMAD's MapLibre canvas.
- Automated scraping of Google Maps web interfaces.
- Training or fine-tuning ML/AI models on Google Maps Content or Grounded Output (§10.3.2).
- Bundling any Google-sourced payload into frozen offline `ScenarioContextPackage` or `environment-enrichment` ZIP releases.
