package simgateway

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/artifacts"
	"github.com/SalehAlobaylan/c4isr-systems/internal/externaltracks"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	platformdb "github.com/SalehAlobaylan/c4isr-systems/internal/platform/db"
	"github.com/SalehAlobaylan/c4isr-systems/internal/publicevents"
	"github.com/SalehAlobaylan/c4isr-systems/internal/publicingest"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	SchemaWorldContext   = "emad.world-context.v1"
	SchemaWorldContextV2 = "emad.world-context.v2"

	WorldModeSynthetic  = "synthetic_baseline"
	WorldModeFrozen     = "frozen_snapshot"
	WorldModeHistorical = "historical_time_machine"
	WorldModeLiveLVC    = "live_lvc_stream"

	OriginObserved  = "observed_public_evidence"
	OriginDerived   = "derived_from_observed"
	OriginSynthetic = "synthetic_authored"

	// Wave 4 emad.world-context.v2 EO / EW / Maritime hazard & contact kinds
	HazardGNSSDegradationCone  = "gnss_degradation_cone"
	HazardNISARRoadDisturbance = "nisar_road_disturbance"
	HazardOilSlickDrift        = "oil_slick_drift"
	TrackKindSARDarkVessel     = "sar_dark_vessel"
)

type WorldContextRequest struct {
	SnapshotID             string               `json:"snapshotId,omitempty"`
	EnvironmentID          string               `json:"environmentId"`
	Title                  string               `json:"title,omitempty"`
	Mode                   string               `json:"mode"`         // synthetic_baseline | frozen_snapshot | historical_time_machine | live_lvc_stream
	TemporalLens           string               `json:"temporalLens"` // latest | known_at | effective_at
	WindowFrom             *time.Time           `json:"windowFrom,omitempty"`
	WindowTo               *time.Time           `json:"windowTo,omitempty"`
	AsOf                   *time.Time           `json:"asOf,omitempty"`
	DurationS              float64              `json:"durationS,omitempty"`
	Bounds                 *publicingest.Bounds `json:"bounds,omitempty"`
	BlendSyntheticFallback *bool                `json:"blendSyntheticFallback,omitempty"`
	EnableTraffic          *bool                `json:"enableTraffic,omitempty"`
	EnableWeather          *bool                `json:"enableWeather,omitempty"`
	EnableHazards          *bool                `json:"enableHazards,omitempty"`
}

type WorldTrackSample struct {
	TS         float64 `json:"tS"`
	Lon        float64 `json:"lon"`
	Lat        float64 `json:"lat"`
	AltM       float64 `json:"altM"`
	SpeedMps   float64 `json:"speedMps"`
	HeadingDeg float64 `json:"headingDeg"`
	OnGround   bool    `json:"onGround"`
}

type WorldTrackGap struct {
	FromS  float64 `json:"fromS"`
	ToS    float64 `json:"toS"`
	Reason string  `json:"reason"`
}

type WorldTrafficTrack struct {
	ID              string             `json:"id"`
	Callsign        string             `json:"callsign"`
	Kind            string             `json:"kind"` // civilian_airliner | commercial_vessel
	IdentityClaim   string             `json:"identityClaim"`
	EpistemicOrigin string             `json:"epistemicOrigin"`
	SourceID        string             `json:"sourceId,omitempty"`
	Attribution     string             `json:"attribution,omitempty"`
	Affiliation     string             `json:"affiliation"`
	Squawk          string             `json:"squawk,omitempty"`
	IffCooperative  bool               `json:"iffCooperative"`
	Lon             float64            `json:"lon"`
	Lat             float64            `json:"lat"`
	AltM            float64            `json:"altM"`
	SpeedMps        float64            `json:"speedMps"`
	HeadingDeg      float64            `json:"headingDeg"`
	OnGround        bool               `json:"onGround"`
	ObservedAt      string             `json:"observedAt,omitempty"`
	KnownAt         string             `json:"knownAt,omitempty"`
	Samples         []WorldTrackSample `json:"samples,omitempty"`
	Gaps            []WorldTrackGap    `json:"gaps,omitempty"`
	EvidenceIDs     []string           `json:"evidenceIds,omitempty"`
}

type WorldStationWeather struct {
	StationID            string    `json:"stationId"`
	Lon                  float64   `json:"lon"`
	Lat                  float64   `json:"lat"`
	RawMETAR             string    `json:"rawMetar,omitempty"`
	TemperatureC         *float64  `json:"temperatureC,omitempty"`
	DewpointC            *float64  `json:"dewpointC,omitempty"`
	WindDirDeg           *float64  `json:"windDirDeg,omitempty"`
	VariableWind         bool      `json:"variableWind"`
	WindSpeedMps         *float64  `json:"windSpeedMps,omitempty"`
	WindGustMps          *float64  `json:"windGustMps,omitempty"`
	WindEnuMps           []float64 `json:"windEnuMps,omitempty"`
	VisibilityKm         *float64  `json:"visibilityKm,omitempty"`
	VisibilityLowerBound bool      `json:"visibilityLowerBound"`
	AltimeterHPa         *float64  `json:"altimeterHPa,omitempty"`
	ObservedAt           string    `json:"observedAt,omitempty"`
	KnownAt              string    `json:"knownAt,omitempty"`
	SourceID             string    `json:"sourceId,omitempty"`
	EvidenceID           string    `json:"evidenceId,omitempty"`
	Attribution          string    `json:"attribution,omitempty"`
}

type WorldWeatherState struct {
	EpistemicOrigin      string                `json:"epistemicOrigin"`
	StationIDs           []string              `json:"stationIds,omitempty"`
	WindEnuMps           []float64             `json:"windEnuMps,omitempty"`
	WindSpeedMps         *float64              `json:"windSpeedMps,omitempty"`
	WindGustMps          *float64              `json:"windGustMps,omitempty"`
	WindGustSigmaMps     *float64              `json:"windGustSigmaMps,omitempty"`
	TemperatureC         *float64              `json:"temperatureC,omitempty"`
	AltimeterHPa         *float64              `json:"altimeterHPa,omitempty"`
	VisibilityKm         *float64              `json:"visibilityKm,omitempty"`
	VisibilityLowerBound bool                  `json:"visibilityLowerBound"`
	ObservedAt           string                `json:"observedAt,omitempty"`
	KnownAt              string                `json:"knownAt,omitempty"`
	Attribution          string                `json:"attribution,omitempty"`
	Stations             []WorldStationWeather `json:"stations,omitempty"`
}

type WorldHazardZone struct {
	ID                  string      `json:"id"`
	Kind                string      `json:"kind"` // thermal_smoke_plume | flood_closure | seismic_disruption | disaster_alert | gnss_degradation_cone | nisar_road_disturbance | oil_slick_drift
	Title               string      `json:"title"`
	Lon                 float64     `json:"lon"`
	Lat                 float64     `json:"lat"`
	RadiusM             float64     `json:"radiusM"`
	PolygonWgs84        [][]float64 `json:"polygonWgs84,omitempty"`
	PlumeTopAglM        float64     `json:"plumeTopAglM"`
	ExtinctionBetaKmInv float64     `json:"extinctionBetaKmInv"`
	RoadPassable        bool        `json:"roadPassable"`
	RoadSpeedScale      float64     `json:"roadSpeedScale"`
	Severity            string      `json:"severity"`
	EvidenceID          string      `json:"evidenceId,omitempty"`
	GNSSDegradationM    *float64    `json:"gnssDegradationM,omitempty"`
	TimeToImpactHours   *float64    `json:"timeToImpactHours,omitempty"`
	SourceID            string      `json:"sourceId,omitempty"`
	ObservedAt          string      `json:"observedAt,omitempty"`
	KnownAt             string      `json:"knownAt,omitempty"`
	EpistemicOrigin     string      `json:"epistemicOrigin"`
	Attribution         string      `json:"attribution,omitempty"`
}

type WorldOmission struct {
	Family string `json:"family"`
	Reason string `json:"reason"`
}

type WorldProvenanceBadge struct {
	Layer        string   `json:"layer"`
	Label        string   `json:"label"`
	Badge        string   `json:"badge"`
	Origin       string   `json:"origin"`
	Observed     int      `json:"observed,omitempty"`
	Synthetic    int      `json:"synthetic,omitempty"`
	Stations     []string `json:"stations,omitempty"`
	VisibilityKm *float64 `json:"visibilityKm,omitempty"`
	WindSpeedMps *float64 `json:"windSpeedMps,omitempty"`
	Count        int      `json:"count,omitempty"`
	SmokePlumes  int      `json:"smokePlumes,omitempty"`
	RoadHazards  int      `json:"roadHazards,omitempty"`
}

type WorldProvenanceSummary struct {
	Schema                string                 `json:"schema"`
	SnapshotID            string                 `json:"snapshotId,omitempty"`
	Mode                  string                 `json:"mode"`
	TemporalLens          string                 `json:"temporalLens"`
	EnvironmentID         string                 `json:"environmentId"`
	CapturedAt            string                 `json:"capturedAt"`
	WindowFrom            *string                `json:"windowFrom,omitempty"`
	WindowTo              *string                `json:"windowTo,omitempty"`
	AsOf                  *string                `json:"asOf,omitempty"`
	ContextSha256         string                 `json:"contextSha256"`
	TrafficOrigin         string                 `json:"trafficOrigin"`
	TrafficObservedCount  int                    `json:"trafficObservedCount"`
	TrafficSyntheticCount int                    `json:"trafficSyntheticCount"`
	WeatherOrigin         string                 `json:"weatherOrigin"`
	WeatherStations       []string               `json:"weatherStations,omitempty"`
	VisibilityKm          *float64               `json:"visibilityKm,omitempty"`
	SurfaceWindMps        *float64               `json:"surfaceWindMps,omitempty"`
	HazardOrigin          string                 `json:"hazardOrigin"`
	HazardCount           int                    `json:"hazardCount"`
	SmokePlumeCount       int                    `json:"smokePlumeCount"`
	RoadHazardCount       int                    `json:"roadHazardCount"`
	Omissions             []WorldOmission        `json:"omissions,omitempty"`
	Badges                []WorldProvenanceBadge `json:"badges"`
}

type WorldContextBundle struct {
	Schema                 string              `json:"schema"`
	SnapshotID             string              `json:"snapshotId,omitempty"`
	Mode                   string              `json:"mode"`
	TemporalLens           string              `json:"temporalLens"`
	EnvironmentID          string              `json:"environmentId"`
	CapturedAt             string              `json:"capturedAt"`
	WindowFrom             *string             `json:"windowFrom,omitempty"`
	WindowTo               *string             `json:"windowTo,omitempty"`
	AsOf                   *string             `json:"asOf,omitempty"`
	BlendSyntheticFallback bool                `json:"blendSyntheticFallback"`
	EnableTraffic          bool                `json:"enableTraffic"`
	EnableWeather          bool                `json:"enableWeather"`
	EnableHazards          bool                `json:"enableHazards"`
	Traffic                []WorldTrafficTrack `json:"traffic"`
	Weather                *WorldWeatherState  `json:"weather,omitempty"`
	Hazards                []WorldHazardZone   `json:"hazards"`
	Omissions              []WorldOmission     `json:"omissions"`
	ContextSha256          string              `json:"contextSha256"`
}

type WorldSnapshotRecord struct {
	ID            string                 `json:"id"`
	EnvironmentID string                 `json:"environmentId"`
	Title         string                 `json:"title"`
	Mode          string                 `json:"mode"`
	TemporalLens  string                 `json:"temporalLens"`
	WindowFrom    *string                `json:"windowFrom,omitempty"`
	WindowTo      *string                `json:"windowTo,omitempty"`
	AsOf          *string                `json:"asOf,omitempty"`
	ContentSha256 string                 `json:"contentSha256"`
	Summary       WorldProvenanceSummary `json:"summary"`
	BundleBlobKey string                 `json:"bundleBlobKey,omitempty"`
	CreatedBy     string                 `json:"createdBy"`
	CreatedAt     string                 `json:"createdAt"`
	Bundle        *WorldContextBundle    `json:"bundle,omitempty"`
}

type WorldContextStatus struct {
	Mode             string   `json:"mode"`
	ContextSha256    string   `json:"contextSha256"`
	LiveTrackCount   int      `json:"liveTrackCount"`
	WeatherStations  []string `json:"weatherStations,omitempty"`
	VisibilityKm     *float64 `json:"visibilityKm,omitempty"`
	SurfaceWindMps   *float64 `json:"surfaceWindMps,omitempty"`
	ActiveHazards    int      `json:"activeHazards"`
	SmokePlumeCount  int      `json:"smokePlumeCount"`
	LastPolledAt     string   `json:"lastPolledAt"`
	UpdateCount      int      `json:"updateCount"`
	LedgerEntryCount int      `json:"ledgerEntryCount"`
}

type WorldLedgerEntry struct {
	Seq           int                `json:"seq"`
	Tick          int                `json:"tick"`
	VirtualTimeS  float64            `json:"virtualTimeS"`
	At            string             `json:"at"`
	ContextSha256 string             `json:"contextSha256"`
	Bundle        WorldContextBundle `json:"bundle"`
}

type WorldContextPreviewResponse struct {
	Bundle           WorldContextBundle     `json:"bundle"`
	Provenance       WorldProvenanceSummary `json:"provenance"`
	Overlay          map[string]any         `json:"overlay"`
	GatewayConnected bool                   `json:"gatewayConnected"`
}

// WorldContextAssembler builds RBAC-checked, rights-verified PUBLIC_EVIDENCE
// context bundles directly from PostGIS for injection into simulation runs and
// live interactive sessions.
type WorldContextAssembler struct {
	pool   *pgxpool.Pool
	worker *WorkerClient
	store  *Store
	logger *slog.Logger

	boundsMu    sync.RWMutex
	boundsCache map[string]publicingest.Bounds
}

func NewWorldContextAssembler(pool *pgxpool.Pool, worker *WorkerClient, store *Store, logger *slog.Logger) *WorldContextAssembler {
	if logger == nil {
		logger = slog.Default()
	}
	return &WorldContextAssembler{
		pool:        pool,
		worker:      worker,
		store:       store,
		logger:      logger,
		boundsCache: make(map[string]publicingest.Bounds),
	}
}

func normalizeWorldMode(mode string) string {
	switch strings.TrimSpace(mode) {
	case WorldModeFrozen, WorldModeHistorical, WorldModeLiveLVC, WorldModeSynthetic:
		return strings.TrimSpace(mode)
	default:
		return WorldModeSynthetic
	}
}

func normalizeTemporalLens(lens string) string {
	switch strings.TrimSpace(lens) {
	case "known_at", "effective_at", "latest":
		return strings.TrimSpace(lens)
	default:
		return "latest"
	}
}

func boolOrDefault(ptr *bool, fallback bool) bool {
	if ptr == nil {
		return fallback
	}
	return *ptr
}

func metarWindToEnu(fromDeg, speedMps float64) []float64 {
	rad := fromDeg * math.Pi / 180.0
	spd := math.Max(0.0, speedMps)
	ve := math.Round((-spd*math.Sin(rad))*100) / 100
	vn := math.Round((-spd*math.Cos(rad))*100) / 100
	return []float64{ve, vn, 0.0}
}

func padBounds(b publicingest.Bounds, pad float64) publicingest.Bounds {
	out := publicingest.Bounds{
		West:  math.Max(-180, b.West-pad),
		South: math.Max(-90, b.South-pad),
		East:  math.Min(180, b.East+pad),
		North: math.Min(90, b.North+pad),
	}
	return out
}

func defaultBoundsForEnv(envID string) (publicingest.Bounds, bool) {
	low := strings.ToLower(envID)
	switch {
	case strings.Contains(low, "riyadh"):
		return publicingest.Bounds{West: 46.60, South: 24.64, East: 46.84, North: 24.84}, true
	case strings.Contains(low, "jubail"):
		return publicingest.Bounds{West: 49.45, South: 26.90, East: 49.82, North: 27.18}, true
	case strings.Contains(low, "asir") || strings.Contains(low, "abha"):
		return publicingest.Bounds{West: 42.36, South: 18.10, East: 42.68, North: 18.36}, true
	case strings.Contains(low, "jeddah"):
		return publicingest.Bounds{West: 39.06, South: 21.38, East: 39.32, North: 21.66}, true
	default:
		return publicingest.Bounds{West: 46.60, South: 24.64, East: 46.84, North: 24.84}, false
	}
}

func (a *WorldContextAssembler) resolveBounds(ctx context.Context, envID string, supplied *publicingest.Bounds) publicingest.Bounds {
	if supplied != nil && supplied.Validate() == nil {
		return *supplied
	}
	if envID != "" {
		a.boundsMu.RLock()
		cached, ok := a.boundsCache[envID]
		a.boundsMu.RUnlock()
		if ok {
			return cached
		}
		if a.worker != nil && a.worker.Configured() {
			if st, raw, err := a.worker.DoJSON(ctx, "GET", "/api/sim/environments", nil); err == nil && st == 200 {
				var doc struct {
					Environments []struct {
						ID          string    `json:"id"`
						BoundsWgs84 []float64 `json:"boundsWgs84"`
					} `json:"environments"`
				}
				if json.Unmarshal(raw, &doc) == nil {
					a.boundsMu.Lock()
					for _, e := range doc.Environments {
						if len(e.BoundsWgs84) == 4 {
							b := publicingest.Bounds{
								West:  e.BoundsWgs84[0],
								South: e.BoundsWgs84[1],
								East:  e.BoundsWgs84[2],
								North: e.BoundsWgs84[3],
							}
							if b.Validate() == nil {
								a.boundsCache[e.ID] = b
							}
						}
					}
					cached, ok = a.boundsCache[envID]
					a.boundsMu.Unlock()
					if ok {
						return cached
					}
				}
			}
		}
	}
	fallback, _ := defaultBoundsForEnv(envID)
	return fallback
}

// RebindPublicEvidence rebinds the authenticated principal onto the matching
// PUBLIC_EVIDENCE partition using the caller's own server-issued grants.
func RebindPublicEvidence(ctx context.Context) (context.Context, error) {
	cur, err := access.ResourceFrom(ctx)
	if err != nil {
		return nil, err
	}
	if cur.Partition == access.PublicEvidence {
		return ctx, nil
	}
	pubRes := access.Resource{
		WorkspaceID:   cur.WorkspaceID,
		EnvironmentID: cur.EnvironmentID,
		Partition:     access.PublicEvidence,
	}
	return access.Rebind(ctx, pubRes)
}

func (a *WorldContextAssembler) Assemble(ctx context.Context, req WorldContextRequest) (WorldContextBundle, error) {
	if req.SnapshotID != "" && a.store != nil {
		if snap, ok := a.store.GetWorldSnapshot(ctx, req.SnapshotID); ok && snap.Bundle != nil {
			b := *snap.Bundle
			b.SnapshotID = snap.ID
			return b, nil
		}
	}

	mode := normalizeWorldMode(req.Mode)
	lens := normalizeTemporalLens(req.TemporalLens)
	blendDefault := mode != WorldModeHistorical
	blend := boolOrDefault(req.BlendSyntheticFallback, blendDefault)
	enableTraffic := boolOrDefault(req.EnableTraffic, true)
	enableWeather := boolOrDefault(req.EnableWeather, true)
	enableHazards := boolOrDefault(req.EnableHazards, true)

	now := time.Now().UTC()
	bundle := WorldContextBundle{
		Schema:                 SchemaWorldContext,
		SnapshotID:             req.SnapshotID,
		Mode:                   mode,
		TemporalLens:           lens,
		EnvironmentID:          req.EnvironmentID,
		CapturedAt:             now.Format(time.RFC3339),
		BlendSyntheticFallback: blend,
		EnableTraffic:          enableTraffic,
		EnableWeather:          enableWeather,
		EnableHazards:          enableHazards,
		Traffic:                []WorldTrafficTrack{},
		Hazards:                []WorldHazardZone{},
		Omissions:              []WorldOmission{},
	}
	if req.WindowFrom != nil {
		s := req.WindowFrom.UTC().Format(time.RFC3339)
		bundle.WindowFrom = &s
	}
	if req.WindowTo != nil {
		s := req.WindowTo.UTC().Format(time.RFC3339)
		bundle.WindowTo = &s
	}
	if req.AsOf != nil {
		s := req.AsOf.UTC().Format(time.RFC3339)
		bundle.AsOf = &s
	}

	if mode == WorldModeSynthetic {
		bundle.ContextSha256 = hashWorldBundle(bundle)
		return bundle, nil
	}

	if a.pool == nil {
		bundle.Omissions = append(bundle.Omissions, WorldOmission{
			Family: "public_evidence",
			Reason: "PostGIS database pool unavailable in this gateway instance; falling back cleanly.",
		})
		bundle.ContextSha256 = hashWorldBundle(bundle)
		return bundle, nil
	}

	pubCtx, err := RebindPublicEvidence(ctx)
	if err != nil {
		bundle.Omissions = append(bundle.Omissions, WorldOmission{
			Family: "public_evidence",
			Reason: "Caller lacks PUBLIC_EVIDENCE partition grant (" + err.Error() + "); observed data withheld.",
		})
		bundle.ContextSha256 = hashWorldBundle(bundle)
		return bundle, nil
	}

	bounds := a.resolveBounds(ctx, req.EnvironmentID, req.Bounds)

	if enableTraffic {
		tracks, om := a.assembleTraffic(pubCtx, req, mode, lens, bounds)
		bundle.Traffic = tracks
		if om != nil {
			bundle.Omissions = append(bundle.Omissions, *om)
		}
	}
	if enableWeather {
		weather, om := a.assembleWeather(pubCtx, req, mode, lens, bounds)
		bundle.Weather = weather
		if om != nil {
			bundle.Omissions = append(bundle.Omissions, *om)
		}
	}
	if enableHazards {
		hazards, om := a.assembleHazards(pubCtx, req, mode, lens, bounds)
		bundle.Hazards = hazards
		for _, hz := range hazards {
			if hz.Kind == HazardGNSSDegradationCone || hz.Kind == HazardNISARRoadDisturbance || hz.Kind == HazardOilSlickDrift {
				bundle.Schema = SchemaWorldContextV2
				break
			}
		}
		if om != nil {
			bundle.Omissions = append(bundle.Omissions, *om)
		}
	}

	bundle.ContextSha256 = hashWorldBundle(bundle)
	return bundle, nil
}

func admissionAllowed(raw []byte, now time.Time) (publicingest.Admission, bool) {
	var adm publicingest.Admission
	if json.Unmarshal(raw, &adm) != nil {
		return adm, false
	}
	if !adm.Enabled || !adm.Rights.AllowAnalysis {
		return adm, false
	}
	if adm.Rights.ExpiresAt != nil && !adm.Rights.ExpiresAt.After(now) {
		return adm, false
	}
	return adm, true
}

func (a *WorldContextAssembler) assembleTraffic(
	pubCtx context.Context,
	req WorldContextRequest,
	mode, lens string,
	bounds publicingest.Bounds,
) ([]WorldTrafficTrack, *WorldOmission) {
	if err := access.Require(pubCtx, "tracks.read"); err != nil {
		return []WorldTrafficTrack{}, &WorldOmission{Family: "traffic", Reason: "tracks.read permission not granted on PUBLIC_EVIDENCE"}
	}
	padded := padBounds(bounds, 0.18)

	if mode == WorldModeHistorical {
		if err := access.Require(pubCtx, "observations.read"); err != nil {
			return []WorldTrafficTrack{}, &WorldOmission{Family: "traffic", Reason: "observations.read permission required for historical traffic trajectories"}
		}
		return a.assembleHistoricalTraffic(pubCtx, req, lens, padded)
	}

	rows, err := platformdb.Scoped(a.pool).Query(pubCtx, `
		SELECT s.track_id, s.source_id, s.kind, s.identity_claim, s.last_seen_at,
		       s.latest_evidence_id, s.document, COALESCE(cur_a.document, a.document), c.published_at
		FROM external_track_segments s
		JOIN tracks t ON t.id = s.track_id AND t.scope_id = s.scope_id
		LEFT JOIN track_state st ON st.track_id = s.track_id
		JOIN public_evidence e ON e.id = s.latest_evidence_id AND e.scope_id = s.scope_id
		JOIN public_evidence_catalog c ON c.evidence_id = s.latest_evidence_id AND c.scope_id = s.scope_id
		JOIN source_admissions a ON a.id = e.admission_id
		LEFT JOIN retrieval_profile_revisions rpr ON rpr.admission_id = e.admission_id
		LEFT JOIN retrieval_profile_state rps ON rps.source_id = s.source_id AND rps.scope_id = s.scope_id AND rps.profile_key = rpr.profile_key
		LEFT JOIN source_admissions cur_a ON cur_a.id = rps.admission_id
		WHERE t.status <> 'closed'
		  AND s.last_seen_at >= now() - interval '30 minutes'
		  AND st.position IS NOT NULL
		  AND ST_Intersects(st.position::geometry, ST_MakeEnvelope($1,$2,$3,$4,4326))
		ORDER BY s.last_seen_at DESC, s.track_id
		LIMIT 32`,
		padded.West, padded.South, padded.East, padded.North,
	)
	if err != nil {
		return []WorldTrafficTrack{}, &WorldOmission{Family: "traffic", Reason: "external_track_segments unavailable: " + err.Error()}
	}
	defer rows.Close()

	now := time.Now().UTC()
	out := make([]WorldTrafficTrack, 0, 16)
	for rows.Next() {
		var trackID, sourceID, kind, idClaim, evID string
		var lastSeen, publishedAt time.Time
		var docRaw, admRaw []byte
		if scanErr := rows.Scan(&trackID, &sourceID, &kind, &idClaim, &lastSeen, &evID, &docRaw, &admRaw, &publishedAt); scanErr != nil {
			continue
		}
		adm, ok := admissionAllowed(admRaw, now)
		if !ok {
			continue
		}
		var obs publicingest.MovingObservation
		if json.Unmarshal(docRaw, &obs) != nil {
			continue
		}
		out = append(out, movingObsToWorldTrack(trackID, sourceID, kind, idClaim, evID, publishedAt, adm.Rights.Attribution, obs))
	}
	return out, nil
}

func (a *WorldContextAssembler) assembleHistoricalTraffic(
	pubCtx context.Context,
	req WorldContextRequest,
	lens string,
	padded publicingest.Bounds,
) ([]WorldTrafficTrack, *WorldOmission) {
	now := time.Now().UTC()
	to := now
	if req.WindowTo != nil && !req.WindowTo.IsZero() {
		to = req.WindowTo.UTC()
	}
	from := to.Add(-15 * time.Minute)
	if req.WindowFrom != nil && !req.WindowFrom.IsZero() {
		from = req.WindowFrom.UTC()
	}
	if !to.After(from) {
		to = from.Add(5 * time.Minute)
	}
	if to.Sub(from) > 6*time.Hour {
		from = to.Add(-6 * time.Hour)
	}
	var cutoff *time.Time
	if lens == "known_at" {
		if req.AsOf != nil {
			t := req.AsOf.UTC()
			cutoff = &t
		} else {
			t := to
			cutoff = &t
		}
	}

	rows, err := platformdb.Scoped(a.pool).Query(pubCtx, `
		SELECT x.track_id, x.source_id, x.evidence_id, x.observed_at, x.document,
		       COALESCE(cur_a.document, a.document), c.published_at
		FROM external_track_associations x
		JOIN public_evidence e ON (e.id, e.scope_id) = (x.evidence_id, x.scope_id)
		JOIN public_evidence_catalog c ON (c.evidence_id, c.scope_id) = (x.evidence_id, x.scope_id)
		JOIN source_admissions a ON a.id = e.admission_id
		LEFT JOIN retrieval_profile_revisions rpr ON rpr.admission_id = e.admission_id
		LEFT JOIN retrieval_profile_state rps ON rps.source_id = x.source_id AND rps.scope_id = x.scope_id AND rps.profile_key = rpr.profile_key
		LEFT JOIN source_admissions cur_a ON cur_a.id = rps.admission_id
		WHERE x.observed_at >= $1 AND x.observed_at < $2
		  AND ($3::timestamptz IS NULL OR c.published_at <= $3)
		  AND ST_Intersects(
		        ST_SetSRID(ST_MakePoint((x.document#>>'{reported,position,lng}')::float8, (x.document#>>'{reported,position,lat}')::float8), 4326),
		        ST_MakeEnvelope($4,$5,$6,$7,4326)
		      )
		ORDER BY x.track_id, x.observed_at ASC, x.evidence_id ASC
		LIMIT 600`,
		from, to, cutoff, padded.West, padded.South, padded.East, padded.North,
	)
	if err != nil {
		return []WorldTrafficTrack{}, &WorldOmission{Family: "traffic", Reason: "historical external track query failed: " + err.Error()}
	}
	defer rows.Close()

	type grouped struct {
		sourceID    string
		attribution string
		kind        string
		items       []externaltracks.HistoryItem
	}
	byTrack := make(map[string]*grouped)
	order := []string{}
	for rows.Next() {
		var trackID, sourceID, evID string
		var obsAt, pubAt time.Time
		var assocRaw, admRaw []byte
		if scanErr := rows.Scan(&trackID, &sourceID, &evID, &obsAt, &assocRaw, &admRaw, &pubAt); scanErr != nil {
			continue
		}
		adm, ok := admissionAllowed(admRaw, now)
		if !ok {
			continue
		}
		var assoc externaltracks.Association
		if json.Unmarshal(assocRaw, &assoc) != nil {
			continue
		}
		g, exists := byTrack[trackID]
		if !exists {
			if len(order) >= 24 {
				continue
			}
			g = &grouped{sourceID: sourceID, attribution: adm.Rights.Attribution, kind: assoc.Reported.Kind}
			byTrack[trackID] = g
			order = append(order, trackID)
		}
		g.items = append(g.items, externaltracks.HistoryItem{
			Association: assoc,
			AvailableAt: pubAt.UTC(),
		})
	}

	simDur := req.DurationS
	if simDur <= 0 {
		simDur = 120.0
	}
	winSpanS := math.Max(1.0, to.Sub(from).Seconds())
	timeScale := 1.0
	if winSpanS > simDur*1.5 {
		timeScale = simDur / winSpanS
	}

	out := make([]WorldTrafficTrack, 0, len(order))
	for _, tid := range order {
		g := byTrack[tid]
		if len(g.items) == 0 {
			continue
		}
		first := g.items[0]
		tr := movingObsToWorldTrack(tid, g.sourceID, first.Reported.Kind, first.Reported.IdentityClaim, first.EvidenceID, first.AvailableAt, g.attribution, first.Reported)
		tr.Samples = make([]WorldTrackSample, 0, len(g.items))
		tr.EvidenceIDs = make([]string, 0, len(g.items))
		for _, it := range g.items {
			if it.Decision == "QUARANTINED" {
				continue
			}
			tRel := math.Max(0.0, it.ObservedAt.Sub(from).Seconds()*timeScale)
			altM, onGround, _ := extractAircraftClaims(it.Reported)
			spd := tr.SpeedMps
			if it.Reported.SpeedMPS != nil {
				spd = *it.Reported.SpeedMPS
			}
			hdg := tr.HeadingDeg
			if it.Reported.Course != nil {
				hdg = *it.Reported.Course
			}
			tr.Samples = append(tr.Samples, WorldTrackSample{
				TS:         math.Round(tRel*100) / 100,
				Lon:        it.Reported.Position.Lng,
				Lat:        it.Reported.Position.Lat,
				AltM:       altM,
				SpeedMps:   spd,
				HeadingDeg: hdg,
				OnGround:   onGround,
			})
			tr.EvidenceIDs = append(tr.EvidenceIDs, it.EvidenceID)
		}
		gaps := externaltracks.SelectedGaps(g.items, from, to, g.kind, false)
		for _, gp := range gaps {
			fs := math.Max(0.0, gp.From.Sub(from).Seconds()*timeScale)
			ts := math.Max(fs, gp.To.Sub(from).Seconds()*timeScale)
			if ts-fs >= 1.0 {
				tr.Gaps = append(tr.Gaps, WorldTrackGap{
					FromS:  math.Round(fs*100) / 100,
					ToS:    math.Round(ts*100) / 100,
					Reason: gp.Reason,
				})
			}
		}
		out = append(out, tr)
	}
	return out, nil
}

func extractAircraftClaims(obs publicingest.MovingObservation) (altM float64, onGround bool, label string) {
	if obs.Kind == "vessel" {
		altM = 2.0
		if name, ok := obs.Claims["shipName"].(string); ok && strings.TrimSpace(name) != "" {
			label = strings.TrimSpace(name)
		}
		return altM, false, label
	}
	altM = 1800.0
	if v, ok := obs.Claims["barometricAltitudeMetres"].(float64); ok && v > 0 {
		altM = v
	}
	if og, ok := obs.Claims["onGround"].(bool); ok {
		onGround = og
	}
	if cs, ok := obs.Claims["callsign"].(string); ok && strings.TrimSpace(cs) != "" {
		label = strings.TrimSpace(cs)
	}
	return altM, onGround, label
}

func movingObsToWorldTrack(
	trackID, sourceID, kind, idClaim, evID string,
	publishedAt time.Time,
	attribution string,
	obs publicingest.MovingObservation,
) WorldTrafficTrack {
	isVessel := kind == "vessel"
	altM, onGround, label := extractAircraftClaims(obs)
	if label == "" {
		if isVessel {
			label = "MMSI-" + idClaim
		} else {
			label = strings.ToUpper(idClaim)
		}
	}
	spd := 165.0
	if isVessel {
		spd = 6.0
	}
	if obs.SpeedMPS != nil {
		spd = *obs.SpeedMPS
	}
	hdg := 90.0
	if obs.Course != nil {
		hdg = *obs.Course
	}
	trKind := "civilian_airliner"
	squawk := "2401"
	if isVessel {
		trKind = "commercial_vessel"
		squawk = "AIS-" + idClaim
	}
	return WorldTrafficTrack{
		ID:              trackID,
		Callsign:        label,
		Kind:            trKind,
		IdentityClaim:   idClaim,
		EpistemicOrigin: OriginObserved,
		SourceID:        sourceID,
		Attribution:     attribution,
		Affiliation:     "unassessed",
		Squawk:          squawk,
		IffCooperative:  true,
		Lon:             obs.Position.Lng,
		Lat:             obs.Position.Lat,
		AltM:            altM,
		SpeedMps:        spd,
		HeadingDeg:      hdg,
		OnGround:        onGround,
		ObservedAt:      obs.ObservedAt.UTC().Format(time.RFC3339),
		KnownAt:         publishedAt.UTC().Format(time.RFC3339),
		EvidenceIDs:     []string{evID},
	}
}

func (a *WorldContextAssembler) assembleWeather(
	pubCtx context.Context,
	req WorldContextRequest,
	mode, lens string,
	bounds publicingest.Bounds,
) (*WorldWeatherState, *WorldOmission) {
	if err := access.Require(pubCtx, "sources.read"); err != nil {
		return nil, &WorldOmission{Family: "weather", Reason: "sources.read permission not granted on PUBLIC_EVIDENCE"}
	}
	padded := padBounds(bounds, 0.75)

	var cutoff *time.Time
	var from, to *time.Time
	if mode == WorldModeHistorical {
		if req.WindowFrom != nil {
			t := req.WindowFrom.UTC()
			from = &t
		}
		if req.WindowTo != nil {
			t := req.WindowTo.UTC()
			to = &t
		}
		if lens == "known_at" {
			if req.AsOf != nil {
				t := req.AsOf.UTC()
				cutoff = &t
			} else if to != nil {
				cutoff = to
			}
		}
	} else {
		freshFloor := time.Now().UTC().Add(-24 * time.Hour)
		from = &freshFloor
	}

	rows, err := platformdb.Scoped(a.pool).Query(pubCtx, `
		WITH filtered AS (
			SELECT r.evidence_id, r.source_id, r.record_key, r.valid_from, r.revision_at, r.known_at,
			       e.document, COALESCE(cur_a.document, a.document) AS admission_doc, c.published_at
			FROM public_context_records r
			JOIN public_evidence e ON (e.id, e.scope_id) = (r.evidence_id, r.scope_id)
			JOIN public_evidence_catalog c ON (c.evidence_id, c.scope_id) = (r.evidence_id, r.scope_id)
			JOIN source_admissions a ON a.id = e.admission_id
			LEFT JOIN retrieval_profile_revisions rpr ON rpr.admission_id = e.admission_id
			LEFT JOIN retrieval_profile_state rps ON rps.source_id = r.source_id AND rps.scope_id = r.scope_id AND rps.profile_key = rpr.profile_key
			LEFT JOIN source_admissions cur_a ON cur_a.id = rps.admission_id
			WHERE r.kind = 'WEATHER'
			  AND ST_Intersects(r.position, ST_MakeEnvelope($1,$2,$3,$4,4326))
			  AND ($5::timestamptz IS NULL OR r.valid_to >= $5)
			  AND ($6::timestamptz IS NULL OR r.valid_from <= $6)
			  AND ($7::timestamptz IS NULL OR c.published_at <= $7)
		)
		SELECT DISTINCT ON (source_id, record_key)
		       evidence_id, source_id, document, admission_doc, published_at
		FROM filtered
		ORDER BY source_id, record_key, revision_at DESC, known_at DESC, evidence_id DESC
		LIMIT 12`,
		padded.West, padded.South, padded.East, padded.North, from, to, cutoff,
	)
	if err != nil {
		return nil, &WorldOmission{Family: "weather", Reason: "public_context_records weather query failed: " + err.Error()}
	}
	defer rows.Close()

	now := time.Now().UTC()
	stations := make([]WorldStationWeather, 0, 6)
	for rows.Next() {
		var evID, srcID string
		var docRaw, admRaw []byte
		var pubAt time.Time
		if scanErr := rows.Scan(&evID, &srcID, &docRaw, &admRaw, &pubAt); scanErr != nil {
			continue
		}
		adm, ok := admissionAllowed(admRaw, now)
		if !ok {
			continue
		}
		var ev publicingest.Evidence
		if json.Unmarshal(docRaw, &ev) != nil || ev.Context == nil || ev.Context.Weather == nil {
			continue
		}
		w := ev.Context.Weather
		st := WorldStationWeather{
			StationID:            w.StationID,
			Lon:                  ev.Context.Position.Lng,
			Lat:                  ev.Context.Position.Lat,
			RawMETAR:             w.RawMETAR,
			TemperatureC:         w.TemperatureC,
			DewpointC:            w.DewpointC,
			WindDirDeg:           w.WindDirectionDegrees,
			VariableWind:         w.VariableWind,
			WindSpeedMps:         w.WindSpeedMPS,
			WindGustMps:          w.WindGustMPS,
			VisibilityLowerBound: w.VisibilityLowerBound,
			AltimeterHPa:         w.AltimeterHPa,
			ObservedAt:           ev.Context.From.UTC().Format(time.RFC3339),
			KnownAt:              pubAt.UTC().Format(time.RFC3339),
			SourceID:             srcID,
			EvidenceID:           evID,
			Attribution:          adm.Rights.Attribution,
		}
		if w.WindDirectionDegrees != nil && w.WindSpeedMPS != nil && !w.VariableWind {
			st.WindEnuMps = metarWindToEnu(*w.WindDirectionDegrees, *w.WindSpeedMPS)
		}
		if w.VisibilityStatuteMiles != nil {
			km := math.Round(math.Max(0.2, math.Min(40.0, *w.VisibilityStatuteMiles*1.60934))*100) / 100
			st.VisibilityKm = &km
		}
		stations = append(stations, st)
	}
	if len(stations) == 0 {
		return nil, nil
	}

	clon := 0.5 * (bounds.West + bounds.East)
	clat := 0.5 * (bounds.South + bounds.North)
	return blendStationsIDW(stations, clon, clat), nil
}

func blendStationsIDW(stations []WorldStationWeather, clon, clat float64) *WorldWeatherState {
	state := &WorldWeatherState{
		EpistemicOrigin: OriginObserved,
		Stations:        stations,
		ObservedAt:      stations[0].ObservedAt,
		KnownAt:         stations[0].KnownAt,
		Attribution:     stations[0].Attribution,
	}
	var weNum, wnNum, wDen float64
	var tNum, tDen float64
	var pNum, pDen float64
	var minVis *float64
	var maxGust *float64
	allVisLB := true

	for _, st := range stations {
		if st.StationID != "" {
			state.StationIDs = append(state.StationIDs, st.StationID)
		}
		d := math.Hypot(st.Lon-clon, st.Lat-clat)
		wt := 1.0 / math.Max(0.02, d*d)
		if len(st.WindEnuMps) >= 2 {
			weNum += wt * st.WindEnuMps[0]
			wnNum += wt * st.WindEnuMps[1]
			wDen += wt
		}
		if st.TemperatureC != nil {
			tNum += wt * (*st.TemperatureC)
			tDen += wt
		}
		if st.AltimeterHPa != nil {
			pNum += wt * (*st.AltimeterHPa)
			pDen += wt
		}
		if st.WindGustMps != nil {
			if maxGust == nil || *st.WindGustMps > *maxGust {
				v := *st.WindGustMps
				maxGust = &v
			}
		}
		if st.VisibilityKm != nil {
			if minVis == nil || *st.VisibilityKm < *minVis {
				v := *st.VisibilityKm
				minVis = &v
			}
			if !st.VisibilityLowerBound {
				allVisLB = false
			}
		}
	}
	if wDen > 0 {
		we := math.Round((weNum/wDen)*100) / 100
		wn := math.Round((wnNum/wDen)*100) / 100
		spd := math.Round(math.Hypot(we, wn)*100) / 100
		state.WindEnuMps = []float64{we, wn, 0.0}
		state.WindSpeedMps = &spd
	}
	if maxGust != nil {
		g := math.Round(*maxGust*100) / 100
		state.WindGustMps = &g
		baseSpd := 0.0
		if state.WindSpeedMps != nil {
			baseSpd = *state.WindSpeedMps
		}
		sig := math.Round(math.Max(1.5, math.Min(12.0, g-baseSpd+1.5))*100) / 100
		state.WindGustSigmaMps = &sig
	}
	if tDen > 0 {
		t := math.Round((tNum/tDen)*100) / 100
		state.TemperatureC = &t
	}
	if pDen > 0 {
		p := math.Round((pNum/pDen)*10) / 10
		state.AltimeterHPa = &p
	}
	if minVis != nil {
		state.VisibilityKm = minVis
		state.VisibilityLowerBound = allVisLB
	}
	return state
}

func (a *WorldContextAssembler) assembleHazards(
	pubCtx context.Context,
	req WorldContextRequest,
	mode, lens string,
	bounds publicingest.Bounds,
) ([]WorldHazardZone, *WorldOmission) {
	padded := padBounds(bounds, 0.12)
	hazards := make([]WorldHazardZone, 0, 12)
	var omission *WorldOmission

	// 1. Public Events (NASA FIRMS thermal/smoke, USGS seismic, GDACS alerts)
	if err := access.Require(pubCtx, "observations.read"); err != nil {
		omission = &WorldOmission{Family: "hazards", Reason: "observations.read permission not granted for public hazard events"}
	} else {
		f := publicevents.Filters{
			View:          "latest",
			Revisions:     "latest",
			HideWithdrawn: true,
			Bounds:        &padded,
			Limit:         40,
		}
		if mode == WorldModeHistorical {
			f.View = lens
			if lens != "latest" {
				if req.AsOf != nil {
					t := req.AsOf.UTC()
					f.AsOf = &t
				} else if req.WindowTo != nil {
					t := req.WindowTo.UTC()
					f.AsOf = &t
				} else {
					t := time.Now().UTC()
					f.AsOf = &t
				}
			}
			f.ObservedFrom = req.WindowFrom
			f.ObservedTo = req.WindowTo
		} else {
			lookback := time.Now().UTC().Add(-72 * time.Hour)
			f.ObservedFrom = &lookback
		}
		if res, qErr := publicevents.Query(pubCtx, a.pool, f, "", false); qErr == nil {
			for idx, rawItem := range res.Items {
				if hz, ok := parsePublicEventHazard(rawItem, idx); ok {
					hazards = append(hazards, hz)
				}
			}
		} else {
			omission = &WorldOmission{Family: "hazards", Reason: "public events query unavailable: " + qErr.Error()}
		}
	}

	// 2. Public Context Reports (NASA EONET Floods / GDACS source reports)
	if err := access.Require(pubCtx, "sources.read"); err == nil {
		var cutoff, from, to *time.Time
		if mode == WorldModeHistorical {
			if req.WindowFrom != nil {
				t := req.WindowFrom.UTC()
				from = &t
			}
			if req.WindowTo != nil {
				t := req.WindowTo.UTC()
				to = &t
			}
			if lens == "known_at" {
				if req.AsOf != nil {
					t := req.AsOf.UTC()
					cutoff = &t
				} else if to != nil {
					cutoff = to
				}
			}
		} else {
			freshFloor := time.Now().UTC().Add(-72 * time.Hour)
			from = &freshFloor
		}
		rows, err := platformdb.Scoped(a.pool).Query(pubCtx, `
			SELECT DISTINCT ON (r.source_id, r.record_key)
			       r.evidence_id, r.source_id, e.document, COALESCE(cur_a.document, a.document), c.published_at
			FROM public_context_records r
			JOIN public_evidence e ON (e.id, e.scope_id) = (r.evidence_id, r.scope_id)
			JOIN public_evidence_catalog c ON (c.evidence_id, c.scope_id) = (r.evidence_id, r.scope_id)
			JOIN source_admissions a ON a.id = e.admission_id
			LEFT JOIN retrieval_profile_revisions rpr ON rpr.admission_id = e.admission_id
			LEFT JOIN retrieval_profile_state rps ON rps.source_id = r.source_id AND rps.scope_id = r.scope_id AND rps.profile_key = rpr.profile_key
			LEFT JOIN source_admissions cur_a ON cur_a.id = rps.admission_id
			WHERE r.kind = 'REPORT'
			  AND ST_Intersects(r.position, ST_MakeEnvelope($1,$2,$3,$4,4326))
			  AND ($5::timestamptz IS NULL OR c.published_at <= $5)
			  AND ($6::timestamptz IS NULL OR r.valid_to >= $6)
			  AND ($7::timestamptz IS NULL OR r.valid_from <= $7)
			ORDER BY r.source_id, r.record_key, r.revision_at DESC, r.known_at DESC
			LIMIT 16`,
			padded.West, padded.South, padded.East, padded.North, cutoff, from, to,
		)
		if err == nil {
			defer rows.Close()
			now := time.Now().UTC()
			for rows.Next() {
				var evID, srcID string
				var docRaw, admRaw []byte
				var pubAt time.Time
				if scanErr := rows.Scan(&evID, &srcID, &docRaw, &admRaw, &pubAt); scanErr != nil {
					continue
				}
				adm, ok := admissionAllowed(admRaw, now)
				if !ok {
					continue
				}
				var ev publicingest.Evidence
				if json.Unmarshal(docRaw, &ev) != nil || ev.Context == nil || ev.Context.Report == nil {
					continue
				}
				hzKind := "disaster_alert"
				roadPassable := false
				speedScale := 0.35
				radius := 480.0
				low := strings.ToLower(ev.Context.Title + " " + ev.Context.ExtractionMethod + " " + ev.Context.Report.Claim)
				if strings.Contains(low, "flood") || strings.Contains(low, "flash") {
					hzKind = "flood_closure"
					roadPassable = false
					speedScale = 0.0
					radius = 520.0
				}
				hazards = append(hazards, WorldHazardZone{
					ID:                  "rep-" + evID,
					Kind:                hzKind,
					Title:               ev.Context.Title,
					Lon:                 ev.Context.Position.Lng,
					Lat:                 ev.Context.Position.Lat,
					RadiusM:             radius,
					PlumeTopAglM:        0,
					ExtinctionBetaKmInv: 0,
					RoadPassable:        roadPassable,
					RoadSpeedScale:      speedScale,
					Severity:            nonEmpty(ev.Context.Report.ProviderAlertLevel, "nominal"),
					EvidenceID:          evID,
					SourceID:            srcID,
					ObservedAt:          ev.Context.From.UTC().Format(time.RFC3339),
					KnownAt:             pubAt.UTC().Format(time.RFC3339),
					EpistemicOrigin:     OriginObserved,
					Attribution:         adm.Rights.Attribution,
				})
			}
		}
	}

	// 3. Operational EO/EW Hazards (GNSS degradation cells + latest road/oil-slick runs -> emad.world-context.v2)
	if err := access.Require(pubCtx, "sources.read"); err == nil {
		if rows, err := platformdb.Scoped(a.pool).Query(pubCtx, `
			SELECT DISTINCT ON (cell_key)
			       id, cell_key, classification, ST_Y(ST_Centroid(geometry)), ST_X(ST_Centroid(geometry)), window_to
			FROM gnss_degradation_cells
			WHERE classification = 'confirmed_multi_domain'
			  AND ST_Intersects(geometry, ST_MakeEnvelope($1,$2,$3,$4,4326))
			ORDER BY cell_key, window_to DESC
			LIMIT 8`, padded.West, padded.South, padded.East, padded.North); err == nil {
			for rows.Next() {
				var id, key, cls string
				var lat, lon float64
				var winTo time.Time
				if rows.Scan(&id, &key, &cls, &lat, &lon, &winTo) == nil {
					degM := 250.0
					hazards = append(hazards, WorldHazardZone{
						ID:               "gnss-" + id,
						Kind:             HazardGNSSDegradationCone,
						Title:            "Cross-Domain GNSS Degradation (" + key + ")",
						Lon:              lon,
						Lat:              lat,
						RadiusM:          25000.0,
						RoadPassable:     true,
						RoadSpeedScale:   1.0,
						Severity:         "high",
						GNSSDegradationM: &degM,
						ObservedAt:       winTo.UTC().Format(time.RFC3339),
						EpistemicOrigin:  OriginDerived,
						Attribution:      "EMAD Air/Sea/SAR GNSS Integrity Fusion (navigation-quality indicator only)",
					})
				}
			}
			rows.Close()
		}
	}

	return hazards, omission
}

func parsePublicEventHazard(raw json.RawMessage, idx int) (WorldHazardZone, bool) {
	var doc struct {
		EvidenceID   string `json:"evidenceId"`
		SourceID     string `json:"sourceId"`
		KnownAt      string `json:"knownAt"`
		QualityClass string `json:"qualityClass"`
		Attribution  string `json:"attribution"`
		Reported     struct {
			Type       string `json:"type"`
			Title      string `json:"title"`
			ObservedAt string `json:"observedAt"`
			Withdrawn  bool   `json:"withdrawn"`
			Position   *struct {
				Lng float64 `json:"lng"`
				Lat float64 `json:"lat"`
			} `json:"position"`
			Area *struct {
				Polygon []struct {
					Lng float64 `json:"lng"`
					Lat float64 `json:"lat"`
				} `json:"polygon"`
			} `json:"area"`
			Properties map[string]any `json:"properties"`
		} `json:"reported"`
	}
	if json.Unmarshal(raw, &doc) != nil || doc.Reported.Withdrawn {
		return WorldHazardZone{}, false
	}
	var lon, lat float64
	var poly [][]float64
	if doc.Reported.Position != nil {
		lon, lat = doc.Reported.Position.Lng, doc.Reported.Position.Lat
	} else if doc.Reported.Area != nil && len(doc.Reported.Area.Polygon) > 0 {
		for _, pt := range doc.Reported.Area.Polygon {
			poly = append(poly, []float64{pt.Lng, pt.Lat})
			lon += pt.Lng
			lat += pt.Lat
		}
		lon /= float64(len(doc.Reported.Area.Polygon))
		lat /= float64(len(doc.Reported.Area.Polygon))
	} else {
		return WorldHazardZone{}, false
	}

	lowType := strings.ToLower(doc.Reported.Type + " " + doc.Reported.Title)
	hz := WorldHazardZone{
		ID:              nonEmpty(doc.EvidenceID, fmt.Sprintf("evt-%d", idx+1)),
		Title:           nonEmpty(doc.Reported.Title, doc.Reported.Type),
		Lon:             lon,
		Lat:             lat,
		PolygonWgs84:    poly,
		Severity:        nonEmpty(doc.QualityClass, "nominal"),
		EvidenceID:      doc.EvidenceID,
		SourceID:        doc.SourceID,
		ObservedAt:      doc.Reported.ObservedAt,
		KnownAt:         doc.KnownAt,
		EpistemicOrigin: OriginObserved,
		Attribution:     doc.Attribution,
	}

	switch {
	case strings.Contains(lowType, "fire") || strings.Contains(lowType, "thermal") || strings.Contains(lowType, "firms") || strings.Contains(lowType, "smoke"):
		hz.Kind = "thermal_smoke_plume"
		frp := 18.0
		if v, ok := doc.Reported.Properties["frp"].(float64); ok && v > 0 {
			frp = v
		}
		hz.RadiusM = math.Round(math.Max(280.0, math.Min(900.0, 320.0+frp*4.5)))
		hz.PlumeTopAglM = math.Round(math.Max(420.0, math.Min(1200.0, 520.0+frp*6.0)))
		hz.ExtinctionBetaKmInv = math.Round(math.Max(1.8, math.Min(5.5, 2.2+frp*0.03))*100) / 100
		hz.RoadPassable = true
		hz.RoadSpeedScale = 0.7
	case strings.Contains(lowType, "flood"):
		hz.Kind = "flood_closure"
		hz.RadiusM = 520.0
		hz.RoadPassable = false
		hz.RoadSpeedScale = 0.0
	case strings.Contains(lowType, "quake") || strings.Contains(lowType, "seismic") || strings.Contains(lowType, "eq"):
		hz.Kind = "seismic_disruption"
		hz.RadiusM = 650.0
		hz.RoadPassable = true
		hz.RoadSpeedScale = 0.45
	default:
		hz.Kind = "disaster_alert"
		hz.RadiusM = 400.0
		hz.RoadPassable = true
		hz.RoadSpeedScale = 0.65
	}
	return hz, true
}

func nonEmpty(v, fallback string) string {
	if strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return fallback
}

func hashWorldBundle(b WorldContextBundle) string {
	canon := map[string]any{
		"schema":        b.Schema,
		"mode":          b.Mode,
		"temporalLens":  b.TemporalLens,
		"environmentId": b.EnvironmentID,
		"windowFrom":    b.WindowFrom,
		"windowTo":      b.WindowTo,
		"asOf":          b.AsOf,
		"traffic":       b.Traffic,
		"weather":       b.Weather,
		"hazards":       b.Hazards,
	}
	raw, _ := json.Marshal(canon)
	return artifacts.Hash(raw)
}

func SummarizeWorldBundle(b WorldContextBundle) WorldProvenanceSummary {
	obsTr, synTr := 0, 0
	for _, t := range b.Traffic {
		if t.EpistemicOrigin == OriginObserved {
			obsTr++
		} else {
			synTr++
		}
	}
	trOrigin := OriginSynthetic
	if obsTr > 0 && synTr > 0 {
		trOrigin = OriginDerived
	} else if obsTr > 0 {
		trOrigin = OriginObserved
	}

	wOrigin := OriginSynthetic
	var wStations []string
	var visKm, surfWind *float64
	if b.EnableWeather && b.Weather != nil {
		wOrigin = b.Weather.EpistemicOrigin
		wStations = append([]string(nil), b.Weather.StationIDs...)
		sort.Strings(wStations)
		visKm = b.Weather.VisibilityKm
		surfWind = b.Weather.WindSpeedMps
	}

	smokeN, roadN, hazObs := 0, 0, 0
	if b.EnableHazards {
		for _, h := range b.Hazards {
			if h.Kind == "thermal_smoke_plume" {
				smokeN++
			}
			if !h.RoadPassable || h.RoadSpeedScale < 0.99 {
				roadN++
			}
			if h.EpistemicOrigin == OriginObserved {
				hazObs++
			}
		}
	}
	hazOrigin := OriginSynthetic
	if hazObs > 0 {
		hazOrigin = OriginObserved
	}

	shortBadge := func(origin string) string {
		switch origin {
		case OriginObserved:
			return "OBSERVED"
		case OriginDerived:
			return "DERIVED"
		default:
			return "SYNTHETIC"
		}
	}
	hzBadge := "NONE"
	if b.EnableHazards && len(b.Hazards) > 0 {
		hzBadge = shortBadge(hazOrigin)
	}

	return WorldProvenanceSummary{
		Schema:                b.Schema,
		SnapshotID:            b.SnapshotID,
		Mode:                  b.Mode,
		TemporalLens:          b.TemporalLens,
		EnvironmentID:         b.EnvironmentID,
		CapturedAt:            b.CapturedAt,
		WindowFrom:            b.WindowFrom,
		WindowTo:              b.WindowTo,
		AsOf:                  b.AsOf,
		ContextSha256:         b.ContextSha256,
		TrafficOrigin:         trOrigin,
		TrafficObservedCount:  obsTr,
		TrafficSyntheticCount: synTr,
		WeatherOrigin:         wOrigin,
		WeatherStations:       wStations,
		VisibilityKm:          visKm,
		SurfaceWindMps:        surfWind,
		HazardOrigin:          hazOrigin,
		HazardCount:           len(b.Hazards),
		SmokePlumeCount:       smokeN,
		RoadHazardCount:       roadN,
		Omissions:             b.Omissions,
		Badges: []WorldProvenanceBadge{
			{Layer: "traffic", Label: "Air & Sea Traffic", Badge: shortBadge(trOrigin), Origin: trOrigin, Observed: obsTr, Synthetic: synTr},
			{Layer: "weather", Label: "Atmosphere & METAR", Badge: shortBadge(wOrigin), Origin: wOrigin, Stations: wStations, VisibilityKm: visKm, WindSpeedMps: surfWind},
			{Layer: "hazards", Label: "Public Hazards", Badge: hzBadge, Origin: hazOrigin, Count: len(b.Hazards), SmokePlumes: smokeN, RoadHazards: roadN},
		},
	}
}

func BuildWorldOverlayGeoJSON(b WorldContextBundle) map[string]any {
	features := make([]map[string]any, 0, len(b.Traffic)+len(b.Hazards)+4)
	if b.EnableTraffic {
		for _, tr := range b.Traffic {
			simKind := "world-aircraft"
			if tr.Kind == "commercial_vessel" {
				simKind = "world-vessel"
			}
			features = append(features, map[string]any{
				"type":     "Feature",
				"geometry": map[string]any{"type": "Point", "coordinates": []float64{tr.Lon, tr.Lat}},
				"properties": map[string]any{
					"simKind":         simKind,
					"id":              tr.ID,
					"label":           tr.Callsign,
					"kind":            tr.Kind,
					"headingDeg":      tr.HeadingDeg,
					"speedMps":        tr.SpeedMps,
					"altM":            tr.AltM,
					"epistemicOrigin": tr.EpistemicOrigin,
					"gapCount":        len(tr.Gaps),
				},
			})
		}
	}
	if b.EnableWeather && b.Weather != nil {
		for _, st := range b.Weather.Stations {
			features = append(features, map[string]any{
				"type":     "Feature",
				"geometry": map[string]any{"type": "Point", "coordinates": []float64{st.Lon, st.Lat}},
				"properties": map[string]any{
					"simKind":         "world-weather-station",
					"id":              st.StationID,
					"label":           "METAR " + st.StationID,
					"windSpeedMps":    st.WindSpeedMps,
					"windDirDeg":      st.WindDirDeg,
					"visibilityKm":    st.VisibilityKm,
					"epistemicOrigin": OriginObserved,
				},
			})
		}
	}
	if b.EnableHazards {
		for _, hz := range b.Hazards {
			var geom map[string]any
			if len(hz.PolygonWgs84) >= 3 {
				ring := make([][]float64, 0, len(hz.PolygonWgs84)+1)
				ring = append(ring, hz.PolygonWgs84...)
				first, last := ring[0], ring[len(ring)-1]
				if first[0] != last[0] || first[1] != last[1] {
					ring = append(ring, first)
				}
				geom = map[string]any{"type": "Polygon", "coordinates": [][][]float64{ring}}
			} else {
				geom = map[string]any{"type": "Point", "coordinates": []float64{hz.Lon, hz.Lat}}
			}
			simKind := "world-hazard"
			if hz.Kind == "thermal_smoke_plume" {
				simKind = "world-smoke-plume"
			}
			features = append(features, map[string]any{
				"type":     "Feature",
				"geometry": geom,
				"properties": map[string]any{
					"simKind":         simKind,
					"id":              hz.ID,
					"label":           hz.Title,
					"hazardKind":      hz.Kind,
					"radiusM":         hz.RadiusM,
					"epistemicOrigin": hz.EpistemicOrigin,
				},
			})
		}
	}
	return map[string]any{"type": "FeatureCollection", "features": features}
}

// ResolveForPayload inspects an incoming simulation submission payload, builds
// or loads its WorldContextBundle when requested, and returns both the bundle
// and its provenance summary.
func (a *WorldContextAssembler) ResolveForPayload(
	ctx context.Context,
	envID string,
	payload map[string]any,
) (*WorldContextBundle, *WorldProvenanceSummary, *WorldContextRequest) {
	if a == nil || payload == nil {
		return nil, nil, nil
	}
	if existing, ok := payload["worldContextBundle"].(map[string]any); ok && len(existing) > 0 {
		raw, err := json.Marshal(existing)
		if err == nil {
			var b WorldContextBundle
			if json.Unmarshal(raw, &b) == nil && b.Mode != "" {
				if b.ContextSha256 == "" {
					b.ContextSha256 = hashWorldBundle(b)
				}
				sum := SummarizeWorldBundle(b)
				return &b, &sum, nil
			}
		}
	}
	rawCfg, hasCfg := payload["worldContext"]
	if !hasCfg || rawCfg == nil {
		return nil, nil, nil
	}
	cfgBytes, err := json.Marshal(rawCfg)
	if err != nil {
		return nil, nil, nil
	}
	var req WorldContextRequest
	if err := json.Unmarshal(cfgBytes, &req); err != nil {
		return nil, nil, nil
	}
	if req.EnvironmentID == "" {
		req.EnvironmentID = envID
	}
	if req.DurationS <= 0 {
		if d, ok := payload["durationS"].(float64); ok && d > 0 {
			req.DurationS = d
		}
	}
	bundle, err := a.Assemble(ctx, req)
	if err != nil {
		a.logger.Warn("world context assembly failed; continuing with fallback", "environmentId", req.EnvironmentID, "error", err)
		return nil, nil, &req
	}
	sum := SummarizeWorldBundle(bundle)
	return &bundle, &sum, &req
}
