// Package googlecontext implements EMAD's strictly isolated, feature-flagged
// Google Maps Platform Agent Tools & Places Aggregate intelligence sidecar.
//
// Policy & isolation invariants:
//   - Disabled by default (C4ISR_GOOGLE_CONTEXT_ENABLED=false).
//   - Permanent storage is restricted exclusively to Google IDs (place_id /
//     review_id in place_external_links) and non-reversible EMAD "Customer Value"
//     composite indices (area_composite_indices).
//   - Research chat threads are strictly single-owner (author_principal_id RLS)
//     and capped at <=730 days (Google Maps Platform SST §10.2.2).
//   - Ephemeral caches (eval / raw Places Aggregate POI counts) are hard-capped
//     at <=30 days and auto-purged.
//   - Never writes into PUBLIC_EVIDENCE or offline ScenarioContextPackage exports.
package googlecontext

import (
	"encoding/json"
	"time"
)

// SKU identifies a Google Maps Platform billing unit governed by BudgetManager.
type SKU string

const (
	SKUEssentials    SKU = "MAPS_GROUNDING_ESSENTIALS"
	SKUPro           SKU = "MAPS_GROUNDING_PRO"
	SKUAggregatePro  SKU = "PLACES_AGGREGATE_PRO"
	SKUResolution    SKU = "RESOLUTION_FREE"
)

// Pricing constants (Global Pay-As-You-Go base tier per 1,000 requests).
const (
	FreeCapEssentials = int64(10000)
	FreeCapPro        = int64(5000)
	FreeCapAggregate  = int64(5000)

	RateEssentialsPer1kUSD = 7.00
	RateProPer1kUSD        = 14.00
	RateAggregatePer1kUSD  = 10.00
	SARPerUSD              = 3.75
)

// SourceLink carries mandatory Google Maps attribution links (SST §10.2.1).
type SourceLink struct {
	Title      string `json:"title"`
	PlaceID    string `json:"placeId,omitempty"`
	PlaceURL   string `json:"placeUrl"`
	ReviewsURL string `json:"reviewsUrl,omitempty"`
}

// LatLng represents an explicit WGS84 point.
type LatLng struct {
	Latitude  float64 `json:"latitude"`
	Longitude float64 `json:"longitude"`
}

// Bounds represents an explicit WGS84 bounding box.
type Bounds struct {
	West  float64 `json:"west"`
	South float64 `json:"south"`
	East  float64 `json:"east"`
	North float64 `json:"north"`
}

// StatusResponse reports feature flags, compliance invariants, and SKU budgets.
type StatusResponse struct {
	Enabled             bool             `json:"enabled"`
	ProEnabled          bool             `json:"proEnabled"`
	AllowWeatherTool    bool             `json:"allowWeatherTool"`
	CompositeMapOverlay bool             `json:"compositeMapOverlay"`
	MaxToolsPerPrompt   int              `json:"maxToolsPerPrompt"`
	CopilotProvider     string           `json:"copilotProvider"`
	Budgets             []BudgetSnapshot `json:"budgets"`
	EstimatedMonthUSD   float64          `json:"estimatedMonthUsd"`
	EstimatedMonthSAR   float64          `json:"estimatedMonthSar"`
}

// BudgetSnapshot reports live daily/monthly usage and caps for a single SKU.
type BudgetSnapshot struct {
	SKU                SKU     `json:"sku"`
	PeriodMonth        string  `json:"periodMonth"`
	PeriodDay          string  `json:"periodDay"`
	MonthlySpent       int64   `json:"monthlySpent"`
	MonthlyCap         int64   `json:"monthlyCap"`
	MonthlyFreeCap     int64   `json:"monthlyFreeCap"`
	MonthlyRemaining   int64   `json:"monthlyRemaining"`
	DailySpent         int64   `json:"dailySpent"`
	DailyCap           int64   `json:"dailyCap"`
	DailyRemaining     int64   `json:"dailyRemaining"`
	EstimatedMonthUSD  float64 `json:"estimatedMonthUsd"`
	EstimatedMonthSAR  float64 `json:"estimatedMonthSar"`
}

// ExternalLink represents a permanent place_id / review_id pointer stored in place_external_links.
type ExternalLink struct {
	ID               string    `json:"id"`
	TargetKind       string    `json:"targetKind"`
	TargetID         string    `json:"targetId"`
	Provider         string    `json:"provider"`
	ExternalPlaceID  string    `json:"externalPlaceId"`
	ExternalReviewID string    `json:"externalReviewId,omitempty"`
	ResolvedVia      string    `json:"resolvedVia"`
	CreatedBy        string    `json:"createdBy"`
	CreatedAt        time.Time `json:"createdAt"`
}

// ResolveRequest resolves up to 20 place names or Google Maps URLs at $0.
type ResolveRequest struct {
	Names      []string `json:"names,omitempty"`
	URLs       []string `json:"urls,omitempty"`
	AttachTo   *AttachTarget `json:"attachTo,omitempty"`
}

// AttachTarget optionally attaches resolved Google place_id pointers to an EMAD entity.
type AttachTarget struct {
	TargetKind string `json:"targetKind"` // reference_feature | investigation | area
	TargetID   string `json:"targetId"`
}

// ResolvedPlaceID represents a single $0 Resolution API result.
type ResolvedPlaceID struct {
	Input       string `json:"input"`
	PlaceID     string `json:"placeId"`
	MapsListURL string `json:"mapsListUrl,omitempty"`
	ResolvedVia string `json:"resolvedVia"`
}

// ResolveResponse returns resolved place IDs and any persisted place_external_links.
type ResolveResponse struct {
	SKU      SKU               `json:"sku"`
	Resolved []ResolvedPlaceID `json:"resolved"`
	Attached []ExternalLink    `json:"attached,omitempty"`
}

// SearchPlacesRequest invokes Maps Experience Agent Tools /v1:searchText.
type SearchPlacesRequest struct {
	TextQuery              string  `json:"textQuery"`
	LocationBias           *LatLng `json:"locationBias,omitempty"`
	RadiusMeters           float64 `json:"radiusMeters,omitempty"`
	PageSize               int     `json:"pageSize,omitempty"`
	IncludeExtendedDetails bool    `json:"includeExtendedDetails,omitempty"`
	LanguageCode           string  `json:"languageCode,omitempty"`
	RegionCode             string  `json:"regionCode,omitempty"`
}

// GroundedPlace is a transient display item returned live (never persisted into PostGIS).
type GroundedPlace struct {
	PlaceID    string `json:"placeId"`
	Name       string `json:"name,omitempty"`
	PlaceURL   string `json:"placeUrl,omitempty"`
	ReviewsURL string `json:"reviewsUrl,omitempty"`
}

// SearchPlacesResponse returns grounded text, mandatory source links, and transient 10-min contentToken.
type SearchPlacesResponse struct {
	SKU           SKU             `json:"sku"`
	Summary       string          `json:"summary"`
	Places        []GroundedPlace `json:"places"`
	SourceLinks   []SourceLink    `json:"sourceLinks"`
	ContentToken  string          `json:"contentToken,omitempty"`
	TokenTTLSec   int             `json:"tokenTtlSec,omitempty"`
	Attribution   string          `json:"attribution"`
}

// ComputeRoutesRequest invokes Maps Experience Agent Tools /v1:computeRoutes.
type ComputeRoutesRequest struct {
	Origin                string   `json:"origin"`
	Destination           string   `json:"destination"`
	IntermediateWaypoints []string `json:"intermediateWaypoints,omitempty"`
	TravelMode            string   `json:"travelMode,omitempty"` // DRIVE | WALK | BICYCLE | TRANSIT
	TrafficAware          bool     `json:"trafficAware,omitempty"`
	LanguageCode          string   `json:"languageCode,omitempty"`
}

// ComputeRoutesResponse returns distance, duration, and 10-min retrievalToken.
type ComputeRoutesResponse struct {
	SKU            SKU          `json:"sku"`
	DistanceMeters int64        `json:"distanceMeters"`
	Duration       string       `json:"duration"`
	Summary        string       `json:"summary"`
	RetrievalToken string       `json:"retrievalToken,omitempty"`
	SourceLinks    []SourceLink `json:"sourceLinks"`
	Attribution    string       `json:"attribution"`
}

// SearchAlongRouteRequest invokes /v1:searchAlongRoute (always Pro).
type SearchAlongRouteRequest struct {
	TextQuery              string `json:"textQuery"`
	RetrievalToken         string `json:"retrievalToken,omitempty"`
	Origin                 string `json:"origin,omitempty"`
	Destination            string `json:"destination,omitempty"`
	EncodedPolyline        string `json:"encodedPolyline,omitempty"`
	TravelMode             string `json:"travelMode,omitempty"`
	TrafficAware           bool   `json:"trafficAware,omitempty"`
	IncludeExtendedDetails bool   `json:"includeExtendedDetails,omitempty"`
	LanguageCode           string `json:"languageCode,omitempty"`
}

// AreaInsightsRequest queries Google Places Aggregate API (/v1:computeInsights).
type AreaInsightsRequest struct {
	CircleCenter   LatLng   `json:"circleCenter"`
	RadiusMeters   float64  `json:"radiusMeters"`
	IncludedTypes  []string `json:"includedTypes"`
	OperatingOnly  bool     `json:"operatingOnly"`
	IncludePlaces  bool     `json:"includePlaces,omitempty"`
}

// AreaInsightsResponse holds transient aggregate results (raw count MUST be purged <=30d).
type AreaInsightsResponse struct {
	Count    int64    `json:"count"`
	PlaceIDs []string `json:"placeIds,omitempty"`
}

// CompositeIndexRequest computes a permanent non-reversible EMAD "Customer Value" index.
type CompositeIndexRequest struct {
	CellID                 string   `json:"cellId"`
	AreaLabel              string   `json:"areaLabel"`
	Bounds                 Bounds   `json:"bounds"`
	ProfileVersion         string   `json:"profileVersion,omitempty"` // civil_infrastructure | commercial_vitality | emergency_access
	IncludedTypes          []string `json:"includedTypes,omitempty"`
	IncludeGoogleAggregate bool     `json:"includeGoogleAggregate,omitempty"`
	OpenInputDigests       map[string]string `json:"openInputDigests,omitempty"`
}

// OpenAreaMetrics captures EMAD's own PostGIS Layer-1 metrics inside a study polygon.
type OpenAreaMetrics struct {
	AreaKm2               float64 `json:"areaKm2"`
	ReferenceFeatureCount int64   `json:"referenceFeatureCount"`
	PlaceFeatureCount     int64   `json:"placeFeatureCount"`
	PublicEventCount      int64   `json:"publicEventCount"`
	OpenDensityPerKm2     float64 `json:"openDensityPerKm2"`
}

// CompositeIndex is a persisted non-reversible EMAD "Customer Value" record.
type CompositeIndex struct {
	ID                string            `json:"id"`
	CellID            string            `json:"cellId"`
	AreaLabel         string            `json:"areaLabel"`
	Bounds            Bounds            `json:"bounds"`
	ProfileVersion    string            `json:"profileVersion"`
	FormulaVersion    string            `json:"formulaVersion"`
	CompositeScore    float64           `json:"compositeScore"`
	ActivityBand      string            `json:"activityBand"`
	HybridBlended     bool              `json:"hybridBlended"`
	OpenMetrics       OpenAreaMetrics   `json:"openMetrics"`
	OpenInputDigests  map[string]string `json:"openInputDigests,omitempty"`
	RawCountPurgedAt  *time.Time        `json:"rawCountPurgedAt,omitempty"`
	CreatedBy         string            `json:"createdBy"`
	ComputedAt        time.Time         `json:"computedAt"`
}

// ResearchThread is a per-analyst 2-year research thread (SST §10.2.2).
type ResearchThread struct {
	ID                string            `json:"id"`
	InvestigationID   string            `json:"investigationId,omitempty"`
	AreaID            string            `json:"areaId,omitempty"`
	AuthorPrincipalID string            `json:"authorPrincipalId"`
	Title             string            `json:"title"`
	CreatedAt         time.Time         `json:"createdAt"`
	UpdatedAt         time.Time         `json:"updatedAt"`
	ExpiresAt         time.Time         `json:"expiresAt"`
	Messages          []ResearchMessage `json:"messages,omitempty"`
}

// ResearchMessage is a single persisted Q&A turn inside a per-analyst thread.
type ResearchMessage struct {
	ID                 string           `json:"id"`
	ThreadID           string           `json:"threadId"`
	AuthorPrincipalID  string           `json:"authorPrincipalId"`
	Role               string           `json:"role"`
	PromptText         string           `json:"promptText,omitempty"`
	GroundedOutputText string           `json:"groundedOutputText,omitempty"`
	SourceLinks        []SourceLink     `json:"sourceLinks"`
	ToolCalls          []ToolCallRecord `json:"toolCalls,omitempty"`
	SKUBreakdown       map[SKU]int      `json:"skuBreakdown,omitempty"`
	CreatedAt          time.Time        `json:"createdAt"`
	ExpiresAt          time.Time        `json:"expiresAt"`
}

// ToolCallRecord logs a single bounded tool invocation inside a Copilot turn.
type ToolCallRecord struct {
	Tool    string `json:"tool"`
	SKU     SKU    `json:"sku"`
	Summary string `json:"summary,omitempty"`
}

// CreateThreadRequest starts a new per-analyst research thread.
type CreateThreadRequest struct {
	Title           string `json:"title"`
	InvestigationID string `json:"investigationId,omitempty"`
	AreaID          string `json:"areaId,omitempty"`
}

// CopilotAskRequest submits a bilingual prompt bound to the active study area.
type CopilotAskRequest struct {
	Prompt         string  `json:"prompt"`
	LanguageCode   string  `json:"languageCode,omitempty"` // ar | en
	StudyCenter    *LatLng `json:"studyCenter,omitempty"`
	StudyBounds    *Bounds `json:"studyBounds,omitempty"`
	Origin         string  `json:"origin,omitempty"`
	Destination    string  `json:"destination,omitempty"`
	EnablePro      bool    `json:"enablePro,omitempty"`
	IncludeReviews bool    `json:"includeReviews,omitempty"`
	TrafficAware   bool    `json:"trafficAware,omitempty"`
}

// CopilotAskResponse returns the persisted assistant message plus transient 10-min contentTokens.
type CopilotAskResponse struct {
	ThreadID      string          `json:"threadId"`
	UserMessage   ResearchMessage `json:"userMessage"`
	Assistant     ResearchMessage `json:"assistant"`
	ContentTokens []string        `json:"contentTokens,omitempty"`
	TokenTTLSec   int             `json:"tokenTtlSec,omitempty"`
	Attribution   string          `json:"attribution"`
	ToolWarnings  []string        `json:"toolWarnings,omitempty"`
	CleanRoomHint CleanRoomHint   `json:"cleanRoomHint"`
}

// CleanRoomHint passes ONLY non-Google study geometry/metadata to EMAD's assessment workflow.
type CleanRoomHint struct {
	StudyBounds     *Bounds  `json:"studyBounds,omitempty"`
	StudyCenter     *LatLng  `json:"studyCenter,omitempty"`
	LinkedPlaceIDs  []string `json:"linkedPlaceIds,omitempty"`
	Reminder        string   `json:"reminder"`
}

// RawJSON helper for marshaling compact metadata.
func mustJSON(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage("{}")
	}
	return b
}
