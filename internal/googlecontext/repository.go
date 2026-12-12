package googlecontext

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	db "github.com/SalehAlobaylan/c4isr-systems/internal/platform/db"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/ids"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	MaxEphemeralCacheTTL = 30 * 24 * time.Hour
	MaxChatHistoryTTL    = 730 * 24 * time.Hour
)

// Repository abstracts persistence for links, per-analyst research threads,
// 30-day ephemeral cache, and non-reversible composite area indices.
type Repository interface {
	UpsertExternalLink(ctx context.Context, link ExternalLink) (ExternalLink, error)
	ListExternalLinks(ctx context.Context, targetKind, targetID string) ([]ExternalLink, error)
	DeleteExternalLink(ctx context.Context, id string) error

	CreateThread(ctx context.Context, req CreateThreadRequest) (ResearchThread, error)
	ListThreads(ctx context.Context) ([]ResearchThread, error)
	GetThreadWithMessages(ctx context.Context, threadID string) (ResearchThread, error)
	AppendMessage(ctx context.Context, msg ResearchMessage) (ResearchMessage, error)
	DeleteThread(ctx context.Context, threadID string) error

	PutEphemeralCache(ctx context.Context, cacheKind, requestHash string, payload any, ttl time.Duration) (string, error)
	MarkEphemeralPurged(ctx context.Context, id string) error

	QueryOpenAreaMetrics(ctx context.Context, b Bounds) (OpenAreaMetrics, error)
	InsertCompositeIndex(ctx context.Context, idx CompositeIndex, rawCacheID string) (CompositeIndex, error)
	ListCompositeIndices(ctx context.Context) ([]CompositeIndex, error)
}

// PostgresRepository implements Repository using EMAD's db.Scoped RLS session binding.
type PostgresRepository struct {
	pool *pgxpool.Pool
}

// NewPostgresRepository creates a PostgreSQL/PostGIS repository.
func NewPostgresRepository(pool *pgxpool.Pool) *PostgresRepository {
	return &PostgresRepository{pool: pool}
}

func principalID(ctx context.Context) string {
	p, _, ok := access.From(ctx)
	if !ok || p.ID == "" {
		return "anonymous"
	}
	return p.ID
}

func (r *PostgresRepository) UpsertExternalLink(ctx context.Context, link ExternalLink) (ExternalLink, error) {
	if link.ID == "" {
		link.ID = ids.New("glink")
	}
	if link.Provider == "" {
		link.Provider = "google_maps"
	}
	if link.CreatedBy == "" {
		link.CreatedBy = principalID(ctx)
	}
	if link.CreatedAt.IsZero() {
		link.CreatedAt = time.Now().UTC()
	}
	err := db.Scoped(r.pool).QueryRow(ctx, `
		INSERT INTO place_external_links(id, target_kind, target_id, provider, external_place_id, external_review_id, resolved_via, created_by, created_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
		ON CONFLICT (scope_id, target_kind, target_id, provider, external_place_id)
		DO UPDATE SET external_review_id = CASE WHEN EXCLUDED.external_review_id <> '' THEN EXCLUDED.external_review_id ELSE place_external_links.external_review_id END
		RETURNING id, created_at`,
		link.ID, link.TargetKind, link.TargetID, link.Provider, link.ExternalPlaceID, link.ExternalReviewID, link.ResolvedVia, link.CreatedBy, link.CreatedAt,
	).Scan(&link.ID, &link.CreatedAt)
	return link, err
}

func (r *PostgresRepository) ListExternalLinks(ctx context.Context, targetKind, targetID string) ([]ExternalLink, error) {
	rows, err := db.Scoped(r.pool).Query(ctx, `
		SELECT id, target_kind, target_id, provider, external_place_id, external_review_id, resolved_via, created_by, created_at
		  FROM place_external_links
		 WHERE ($1 = '' OR target_kind = $1)
		   AND ($2 = '' OR target_id = $2)
		 ORDER BY created_at DESC
		 LIMIT 200`, targetKind, targetID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ExternalLink, 0)
	for rows.Next() {
		var l ExternalLink
		if err := rows.Scan(&l.ID, &l.TargetKind, &l.TargetID, &l.Provider, &l.ExternalPlaceID, &l.ExternalReviewID, &l.ResolvedVia, &l.CreatedBy, &l.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func (r *PostgresRepository) DeleteExternalLink(ctx context.Context, id string) error {
	tag, err := db.Scoped(r.pool).Exec(ctx, `DELETE FROM place_external_links WHERE id = $1`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return apperr.NotFound("external place link", id)
	}
	return nil
}

func (r *PostgresRepository) CreateThread(ctx context.Context, req CreateThreadRequest) (ResearchThread, error) {
	now := time.Now().UTC()
	t := ResearchThread{
		ID:                ids.New("gthread"),
		InvestigationID:   req.InvestigationID,
		AreaID:            req.AreaID,
		AuthorPrincipalID: principalID(ctx),
		Title:             req.Title,
		CreatedAt:         now,
		UpdatedAt:         now,
		ExpiresAt:         now.Add(MaxChatHistoryTTL),
	}
	if t.Title == "" {
		t.Title = "Area Research Thread"
	}
	_, err := db.Scoped(r.pool).Exec(ctx, `
		INSERT INTO google_research_threads(id, investigation_id, area_id, author_principal_id, title, created_at, updated_at, expires_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
		t.ID, t.InvestigationID, t.AreaID, t.AuthorPrincipalID, t.Title, t.CreatedAt, t.UpdatedAt, t.ExpiresAt,
	)
	return t, err
}

func (r *PostgresRepository) ListThreads(ctx context.Context) ([]ResearchThread, error) {
	rows, err := db.Scoped(r.pool).Query(ctx, `
		SELECT id, investigation_id, area_id, author_principal_id, title, created_at, updated_at, expires_at
		  FROM google_research_threads
		 ORDER BY updated_at DESC
		 LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ResearchThread, 0)
	for rows.Next() {
		var t ResearchThread
		if err := rows.Scan(&t.ID, &t.InvestigationID, &t.AreaID, &t.AuthorPrincipalID, &t.Title, &t.CreatedAt, &t.UpdatedAt, &t.ExpiresAt); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (r *PostgresRepository) GetThreadWithMessages(ctx context.Context, threadID string) (ResearchThread, error) {
	var t ResearchThread
	err := db.Scoped(r.pool).QueryRow(ctx, `
		SELECT id, investigation_id, area_id, author_principal_id, title, created_at, updated_at, expires_at
		  FROM google_research_threads
		 WHERE id = $1`, threadID,
	).Scan(&t.ID, &t.InvestigationID, &t.AreaID, &t.AuthorPrincipalID, &t.Title, &t.CreatedAt, &t.UpdatedAt, &t.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return ResearchThread{}, apperr.NotFound("research thread", threadID)
	}
	if err != nil {
		return ResearchThread{}, err
	}
	rows, err := db.Scoped(r.pool).Query(ctx, `
		SELECT id, thread_id, author_principal_id, role, prompt_text, grounded_output_text, source_links_json, tool_calls_json, sku_breakdown_json, created_at, expires_at
		  FROM google_research_messages
		 WHERE thread_id = $1
		 ORDER BY created_at ASC`, threadID)
	if err != nil {
		return ResearchThread{}, err
	}
	defer rows.Close()
	t.Messages = make([]ResearchMessage, 0)
	for rows.Next() {
		var m ResearchMessage
		var linksRaw, toolsRaw, skuRaw []byte
		if err := rows.Scan(&m.ID, &m.ThreadID, &m.AuthorPrincipalID, &m.Role, &m.PromptText, &m.GroundedOutputText, &linksRaw, &toolsRaw, &skuRaw, &m.CreatedAt, &m.ExpiresAt); err != nil {
			return ResearchThread{}, err
		}
		_ = json.Unmarshal(linksRaw, &m.SourceLinks)
		_ = json.Unmarshal(toolsRaw, &m.ToolCalls)
		_ = json.Unmarshal(skuRaw, &m.SKUBreakdown)
		t.Messages = append(t.Messages, m)
	}
	return t, rows.Err()
}

func (r *PostgresRepository) AppendMessage(ctx context.Context, msg ResearchMessage) (ResearchMessage, error) {
	now := time.Now().UTC()
	if msg.ID == "" {
		msg.ID = ids.New("gmsg")
	}
	if msg.AuthorPrincipalID == "" {
		msg.AuthorPrincipalID = principalID(ctx)
	}
	if msg.CreatedAt.IsZero() {
		msg.CreatedAt = now
	}
	if msg.ExpiresAt.IsZero() || msg.ExpiresAt.After(msg.CreatedAt.Add(MaxChatHistoryTTL)) {
		msg.ExpiresAt = msg.CreatedAt.Add(MaxChatHistoryTTL)
	}
	if msg.SourceLinks == nil {
		msg.SourceLinks = []SourceLink{}
	}
	err := db.WithTx(ctx, r.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			INSERT INTO google_research_messages(id, thread_id, author_principal_id, role, prompt_text, grounded_output_text, source_links_json, tool_calls_json, sku_breakdown_json, created_at, expires_at)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
			msg.ID, msg.ThreadID, msg.AuthorPrincipalID, msg.Role, msg.PromptText, msg.GroundedOutputText,
			mustJSON(msg.SourceLinks), mustJSON(msg.ToolCalls), mustJSON(msg.SKUBreakdown), msg.CreatedAt, msg.ExpiresAt,
		); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE google_research_threads SET updated_at = $2 WHERE id = $1`, msg.ThreadID, now)
		return err
	})
	return msg, err
}

func (r *PostgresRepository) DeleteThread(ctx context.Context, threadID string) error {
	tag, err := db.Scoped(r.pool).Exec(ctx, `DELETE FROM google_research_threads WHERE id = $1`, threadID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return apperr.NotFound("research thread", threadID)
	}
	return nil
}

func (r *PostgresRepository) PutEphemeralCache(ctx context.Context, cacheKind, requestHash string, payload any, ttl time.Duration) (string, error) {
	if ttl <= 0 || ttl > MaxEphemeralCacheTTL {
		ttl = MaxEphemeralCacheTTL
	}
	now := time.Now().UTC()
	id := ids.New("geph")
	_, err := db.Scoped(r.pool).Exec(ctx, `
		INSERT INTO ephemeral_google_cache(id, cache_kind, request_hash, payload_json, created_at, expires_at)
		VALUES($1,$2,$3,$4,$5,$6)`,
		id, cacheKind, requestHash, mustJSON(payload), now, now.Add(ttl),
	)
	return id, err
}

func (r *PostgresRepository) MarkEphemeralPurged(ctx context.Context, id string) error {
	if id == "" {
		return nil
	}
	_, err := db.Scoped(r.pool).Exec(ctx, `DELETE FROM ephemeral_google_cache WHERE id = $1`, id)
	return err
}

func (r *PostgresRepository) QueryOpenAreaMetrics(ctx context.Context, b Bounds) (OpenAreaMetrics, error) {
	areaKm2 := approximateBoundsAreaKm2(b)
	out := OpenAreaMetrics{AreaKm2: areaKm2}
	if r.pool == nil {
		return out, nil
	}
	envSQL := `ST_MakeEnvelope($1, $2, $3, $4, 4326)`
	var refCount, placeCount, ctxCount, evtCount int64
	if err := db.Scoped(r.pool).QueryRow(ctx,
		`SELECT count(*) FROM reference_features WHERE ST_Intersects(geometry, `+envSQL+`)`,
		b.West, b.South, b.East, b.North,
	).Scan(&refCount); err != nil {
		return OpenAreaMetrics{}, fmt.Errorf("query reference_features open metrics: %w", err)
	}
	if err := db.Scoped(r.pool).QueryRow(ctx,
		`SELECT count(*) FROM geographic_regions WHERE kind = 'place' AND ST_Intersects(geometry, `+envSQL+`)`,
		b.West, b.South, b.East, b.North,
	).Scan(&placeCount); err != nil {
		return OpenAreaMetrics{}, fmt.Errorf("query geographic_regions open metrics: %w", err)
	}
	if err := db.Scoped(r.pool).QueryRow(ctx,
		`SELECT count(*) FROM public_context_records WHERE ST_Intersects(position, `+envSQL+`)`,
		b.West, b.South, b.East, b.North,
	).Scan(&ctxCount); err != nil {
		return OpenAreaMetrics{}, fmt.Errorf("query public_context_records open metrics: %w", err)
	}
	if err := db.Scoped(r.pool).QueryRow(ctx,
		`SELECT count(*)
		   FROM public_event_current c
		   JOIN public_event_revisions r ON r.evidence_id = c.evidence_id AND r.scope_id = c.scope_id
		   JOIN observations o ON o.id = r.observation_id AND o.scope_id = r.scope_id
		  WHERE (o.position IS NOT NULL AND ST_Intersects(o.position::geometry, `+envSQL+`))
		     OR (o.area IS NOT NULL AND ST_Intersects(o.area::geometry, `+envSQL+`))`,
		b.West, b.South, b.East, b.North,
	).Scan(&evtCount); err != nil {
		return OpenAreaMetrics{}, fmt.Errorf("query public_event_current open metrics: %w", err)
	}
	out.ReferenceFeatureCount = refCount
	out.PlaceFeatureCount = placeCount
	out.PublicEventCount = ctxCount + evtCount
	if areaKm2 > 0 {
		out.OpenDensityPerKm2 = math.Round((float64(refCount+placeCount)/areaKm2)*100.0) / 100.0
	}
	return out, nil
}

func (r *PostgresRepository) InsertCompositeIndex(ctx context.Context, idx CompositeIndex, rawCacheID string) (CompositeIndex, error) {
	if idx.ID == "" {
		idx.ID = ids.New("gcomp")
	}
	if idx.CreatedBy == "" {
		idx.CreatedBy = principalID(ctx)
	}
	if idx.ComputedAt.IsZero() {
		idx.ComputedAt = time.Now().UTC()
	}
	_, err := db.Scoped(r.pool).Exec(ctx, `
		INSERT INTO area_composite_indices(
			id, cell_id, area_label, geom, profile_version, formula_version,
			composite_score, activity_band, open_input_digests_json, open_metrics_json,
			raw_count_cache_id, raw_count_purged_at, created_by, computed_at
		) VALUES(
			$1, $2, $3, ST_MakeEnvelope($4, $5, $6, $7, 4326), $8, $9,
			$10, $11, $12, $13, $14, $15, $16, $17
		)`,
		idx.ID, idx.CellID, idx.AreaLabel,
		idx.Bounds.West, idx.Bounds.South, idx.Bounds.East, idx.Bounds.North,
		idx.ProfileVersion, idx.FormulaVersion,
		idx.CompositeScore, idx.ActivityBand,
		mustJSON(idx.OpenInputDigests), mustJSON(idx.OpenMetrics),
		rawCacheID, idx.RawCountPurgedAt, idx.CreatedBy, idx.ComputedAt,
	)
	return idx, err
}

func (r *PostgresRepository) ListCompositeIndices(ctx context.Context) ([]CompositeIndex, error) {
	rows, err := db.Scoped(r.pool).Query(ctx, `
		SELECT id, cell_id, area_label,
		       ST_XMin(geom), ST_YMin(geom), ST_XMax(geom), ST_YMax(geom),
		       profile_version, formula_version, composite_score, activity_band,
		       open_input_digests_json, open_metrics_json, raw_count_cache_id, raw_count_purged_at,
		       created_by, computed_at
		  FROM area_composite_indices
		 ORDER BY computed_at DESC
		 LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]CompositeIndex, 0)
	for rows.Next() {
		var idx CompositeIndex
		var digestsRaw, metricsRaw []byte
		var rawCacheID string
		if err := rows.Scan(
			&idx.ID, &idx.CellID, &idx.AreaLabel,
			&idx.Bounds.West, &idx.Bounds.South, &idx.Bounds.East, &idx.Bounds.North,
			&idx.ProfileVersion, &idx.FormulaVersion, &idx.CompositeScore, &idx.ActivityBand,
			&digestsRaw, &metricsRaw, &rawCacheID, &idx.RawCountPurgedAt,
			&idx.CreatedBy, &idx.ComputedAt,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(digestsRaw, &idx.OpenInputDigests)
		_ = json.Unmarshal(metricsRaw, &idx.OpenMetrics)
		idx.HybridBlended = rawCacheID != ""
		out = append(out, idx)
	}
	return out, rows.Err()
}

func approximateBoundsAreaKm2(b Bounds) float64 {
	if b.East <= b.West || b.North <= b.South {
		return 0
	}
	midLatRad := ((b.South + b.North) / 2.0) * math.Pi / 180.0
	heightKm := (b.North - b.South) * 111.32
	widthKm := (b.East - b.West) * 111.32 * math.Cos(midLatRad)
	return math.Round(math.Abs(heightKm*widthKm)*1000.0) / 1000.0
}

// MemoryRepository is an in-process Repository for fast deterministic unit tests.
type MemoryRepository struct {
	mu           sync.Mutex
	links        map[string]ExternalLink
	threads      map[string]ResearchThread
	messages     map[string][]ResearchMessage
	ephemeral    map[string]ephemeralEntry
	composites   []CompositeIndex
	OpenMetrics  OpenAreaMetrics
}

type ephemeralEntry struct {
	kind      string
	hash      string
	expiresAt time.Time
	purged    bool
}

// NewMemoryRepository builds an in-memory Repository for tests.
func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		links:     map[string]ExternalLink{},
		threads:   map[string]ResearchThread{},
		messages:  map[string][]ResearchMessage{},
		ephemeral: map[string]ephemeralEntry{},
	}
}

func (m *MemoryRepository) UpsertExternalLink(ctx context.Context, link ExternalLink) (ExternalLink, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if link.ID == "" {
		link.ID = ids.New("glink")
	}
	if link.Provider == "" {
		link.Provider = "google_maps"
	}
	if link.CreatedBy == "" {
		link.CreatedBy = principalID(ctx)
	}
	if link.CreatedAt.IsZero() {
		link.CreatedAt = time.Now().UTC()
	}
	m.links[link.ID] = link
	return link, nil
}

func (m *MemoryRepository) ListExternalLinks(_ context.Context, targetKind, targetID string) ([]ExternalLink, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]ExternalLink, 0)
	for _, l := range m.links {
		if (targetKind == "" || l.TargetKind == targetKind) && (targetID == "" || l.TargetID == targetID) {
			out = append(out, l)
		}
	}
	return out, nil
}

func (m *MemoryRepository) DeleteExternalLink(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.links[id]; !ok {
		return apperr.NotFound("external place link", id)
	}
	delete(m.links, id)
	return nil
}

func (m *MemoryRepository) CreateThread(ctx context.Context, req CreateThreadRequest) (ResearchThread, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now().UTC()
	t := ResearchThread{
		ID:                ids.New("gthread"),
		InvestigationID:   req.InvestigationID,
		AreaID:            req.AreaID,
		AuthorPrincipalID: principalID(ctx),
		Title:             req.Title,
		CreatedAt:         now,
		UpdatedAt:         now,
		ExpiresAt:         now.Add(MaxChatHistoryTTL),
	}
	if t.Title == "" {
		t.Title = "Area Research Thread"
	}
	m.threads[t.ID] = t
	return t, nil
}

func (m *MemoryRepository) ListThreads(ctx context.Context) ([]ResearchThread, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	owner := principalID(ctx)
	now := time.Now().UTC()
	out := make([]ResearchThread, 0)
	for _, t := range m.threads {
		if t.AuthorPrincipalID == owner && t.ExpiresAt.After(now) {
			out = append(out, t)
		}
	}
	return out, nil
}

func (m *MemoryRepository) GetThreadWithMessages(ctx context.Context, threadID string) (ResearchThread, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.threads[threadID]
	if !ok || t.AuthorPrincipalID != principalID(ctx) || !t.ExpiresAt.After(time.Now().UTC()) {
		return ResearchThread{}, apperr.NotFound("research thread", threadID)
	}
	t.Messages = append([]ResearchMessage(nil), m.messages[threadID]...)
	return t, nil
}

func (m *MemoryRepository) AppendMessage(ctx context.Context, msg ResearchMessage) (ResearchMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.threads[msg.ThreadID]
	if !ok || t.AuthorPrincipalID != principalID(ctx) {
		return ResearchMessage{}, apperr.NotFound("research thread", msg.ThreadID)
	}
	now := time.Now().UTC()
	if msg.ID == "" {
		msg.ID = ids.New("gmsg")
	}
	if msg.AuthorPrincipalID == "" {
		msg.AuthorPrincipalID = principalID(ctx)
	}
	if msg.CreatedAt.IsZero() {
		msg.CreatedAt = now
	}
	if msg.ExpiresAt.IsZero() || msg.ExpiresAt.After(msg.CreatedAt.Add(MaxChatHistoryTTL)) {
		msg.ExpiresAt = msg.CreatedAt.Add(MaxChatHistoryTTL)
	}
	m.messages[msg.ThreadID] = append(m.messages[msg.ThreadID], msg)
	t.UpdatedAt = now
	m.threads[msg.ThreadID] = t
	return msg, nil
}

func (m *MemoryRepository) DeleteThread(ctx context.Context, threadID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.threads[threadID]
	if !ok || t.AuthorPrincipalID != principalID(ctx) {
		return apperr.NotFound("research thread", threadID)
	}
	delete(m.threads, threadID)
	delete(m.messages, threadID)
	return nil
}

func (m *MemoryRepository) PutEphemeralCache(_ context.Context, cacheKind, requestHash string, _ any, ttl time.Duration) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if ttl <= 0 || ttl > MaxEphemeralCacheTTL {
		return "", fmt.Errorf("ephemeral cache ttl exceeds 30-day limit")
	}
	id := ids.New("geph")
	m.ephemeral[id] = ephemeralEntry{kind: cacheKind, hash: requestHash, expiresAt: time.Now().UTC().Add(ttl)}
	return id, nil
}

func (m *MemoryRepository) MarkEphemeralPurged(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.ephemeral, id)
	return nil
}

// ActiveEphemeralCount returns unpurged ephemeral entries (for compliance tests).
func (m *MemoryRepository) ActiveEphemeralCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.ephemeral)
}

func (m *MemoryRepository) QueryOpenAreaMetrics(_ context.Context, b Bounds) (OpenAreaMetrics, error) {
	out := m.OpenMetrics
	if out.AreaKm2 == 0 {
		out.AreaKm2 = approximateBoundsAreaKm2(b)
	}
	return out, nil
}

func (m *MemoryRepository) InsertCompositeIndex(ctx context.Context, idx CompositeIndex, _ string) (CompositeIndex, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if idx.ID == "" {
		idx.ID = ids.New("gcomp")
	}
	if idx.CreatedBy == "" {
		idx.CreatedBy = principalID(ctx)
	}
	if idx.ComputedAt.IsZero() {
		idx.ComputedAt = time.Now().UTC()
	}
	m.composites = append([]CompositeIndex{idx}, m.composites...)
	return idx, nil
}

func (m *MemoryRepository) ListCompositeIndices(_ context.Context) ([]CompositeIndex, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]CompositeIndex(nil), m.composites...), nil
}
