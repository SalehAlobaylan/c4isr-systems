package googlecontext

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/config"
)

// ErrDisabled indicates the Google Context sidecar is turned off by configuration.
var ErrDisabled = apperr.New("google_context_disabled", "Google Context sidecar is disabled (C4ISR_GOOGLE_CONTEXT_ENABLED=false)")

// Service coordinates feature-flagged Google Maps Agent Tools, free Place ID
// resolution, per-SKU budget enforcement, non-reversible Customer Value scoring,
// and per-analyst 2-year research threads.
type Service struct {
	cfg     config.GoogleContextConfig
	client  Client
	budgets BudgetStore
	repo    Repository
	llm     LLMClient
}

// NewService constructs a Google Context Service with explicit dependencies.
func NewService(cfg config.GoogleContextConfig, client Client, budgets BudgetStore, repo Repository, llm LLMClient) *Service {
	if client == nil {
		client = NewHTTPClient(cfg)
	}
	if llm == nil {
		if cfg.CopilotLLMProvider == "openai_compatible" && cfg.CopilotLLMZeroRetention {
			llm = &OpenAICompatibleLLM{
				Endpoint: cfg.CopilotLLMEndpoint,
				Model:    cfg.CopilotLLMModel,
				APIKey:   cfg.CopilotLLMAPIKey,
			}
		} else {
			llm = DeterministicPlanner{}
		}
	}
	if cfg.MaxToolsPerPrompt <= 0 {
		cfg.MaxToolsPerPrompt = 4
	}
	return &Service{
		cfg:     cfg,
		client:  client,
		budgets: budgets,
		repo:    repo,
		llm:     llm,
	}
}

func (s *Service) requireEnabled() error {
	if !s.cfg.Enabled {
		return ErrDisabled
	}
	return nil
}

func (s *Service) requireProAllowed(sku SKU) error {
	if (sku == SKUPro || sku == SKUAggregatePro) && !s.cfg.ProEnabled {
		return apperr.Forbidden(fmt.Sprintf("%s requires C4ISR_GOOGLE_PRO_ENABLED=true", sku))
	}
	return nil
}

// Status reports current feature flags and live SKU budgets (works even when disabled).
func (s *Service) Status(ctx context.Context) (StatusResponse, error) {
	resp := StatusResponse{
		Enabled:             s.cfg.Enabled,
		ProEnabled:          s.cfg.ProEnabled,
		AllowWeatherTool:    s.cfg.AllowWeatherTool,
		CompositeMapOverlay: s.cfg.CompositeMapOverlay,
		MaxToolsPerPrompt:   s.cfg.MaxToolsPerPrompt,
		CopilotProvider:     s.cfg.CopilotLLMProvider,
	}
	if s.budgets != nil {
		snaps, usd, sar, err := s.budgets.Snapshot(ctx)
		if err == nil {
			resp.Budgets = snaps
			resp.EstimatedMonthUSD = usd
			resp.EstimatedMonthSAR = sar
		}
	}
	return resp, nil
}

// Resolve resolves up to 20 place names and/or Google Maps URLs at $0 and optionally
// stores ONLY the returned external_place_id in place_external_links.
func (s *Service) Resolve(ctx context.Context, req ResolveRequest) (ResolveResponse, error) {
	if err := s.requireEnabled(); err != nil {
		return ResolveResponse{}, err
	}
	if len(req.Names) == 0 && len(req.URLs) == 0 {
		return ResolveResponse{}, apperr.Validation("at least one name or URL is required")
	}
	if len(req.Names) > 20 || len(req.URLs) > 20 {
		return ResolveResponse{}, apperr.Validation("at most 20 names and 20 URLs per resolve request")
	}

	if req.AttachTo != nil {
		tid := strings.TrimSpace(req.AttachTo.TargetID)
		if len(tid) < 1 || len(tid) > 256 || strings.ContainsAny(tid, "\r\n\t\x00") ||
			(req.AttachTo.TargetKind != "reference_feature" && req.AttachTo.TargetKind != "investigation" && req.AttachTo.TargetKind != "area") {
			return ResolveResponse{}, apperr.Validation("attachTo requires valid targetKind and targetId (1..256 chars)")
		}
		req.AttachTo.TargetID = tid
	}
	for _, rawURL := range req.URLs {
		if err := validateGoogleMapsInputURL(rawURL); err != nil {
			return ResolveResponse{}, err
		}
	}

	resolved := make([]ResolvedPlaceID, 0, len(req.Names)+len(req.URLs))
	if len(req.Names) > 0 {
		if err := s.budgets.Reserve(ctx, SKUResolution, 1); err != nil {
			return ResolveResponse{}, err
		}
		items, err := s.client.ResolveNames(ctx, req.Names)
		if err != nil {
			return ResolveResponse{}, err
		}
		resolved = append(resolved, items...)
	}
	if len(req.URLs) > 0 {
		if err := s.budgets.Reserve(ctx, SKUResolution, 1); err != nil {
			return ResolveResponse{}, err
		}
		items, err := s.client.ResolveMapsURLs(ctx, req.URLs)
		if err != nil {
			return ResolveResponse{}, err
		}
		resolved = append(resolved, items...)
	}

	var attached []ExternalLink
	if req.AttachTo != nil && s.repo != nil {
		if req.AttachTo.TargetID == "" || (req.AttachTo.TargetKind != "reference_feature" && req.AttachTo.TargetKind != "investigation" && req.AttachTo.TargetKind != "area") {
			return ResolveResponse{}, apperr.Validation("attachTo requires valid targetKind and targetId")
		}
		for _, item := range resolved {
			if item.PlaceID == "" {
				continue
			}
			saved, err := s.repo.UpsertExternalLink(ctx, ExternalLink{
				TargetKind:      req.AttachTo.TargetKind,
				TargetID:        req.AttachTo.TargetID,
				Provider:        "google_maps",
				ExternalPlaceID: item.PlaceID,
				ResolvedVia:     item.ResolvedVia,
			})
			if err != nil {
				return ResolveResponse{}, err
			}
			attached = append(attached, saved)
		}
	}

	return ResolveResponse{
		SKU:      SKUResolution,
		Resolved: resolved,
		Attached: attached,
	}, nil
}

// ListExternalLinks returns permanent place_id pointers for a target or scope.
func (s *Service) ListExternalLinks(ctx context.Context, targetKind, targetID string) ([]ExternalLink, error) {
	if s.repo == nil {
		return []ExternalLink{}, nil
	}
	return s.repo.ListExternalLinks(ctx, targetKind, targetID)
}

// DeleteExternalLink removes a stored place_id pointer.
func (s *Service) DeleteExternalLink(ctx context.Context, id string) error {
	if s.repo == nil {
		return apperr.NotFound("external place link", id)
	}
	return s.repo.DeleteExternalLink(ctx, id)
}

// SearchPlaces executes a budgeted Maps Experience Agent Tools /v1:searchText call.
func (s *Service) SearchPlaces(ctx context.Context, req SearchPlacesRequest) (SearchPlacesResponse, error) {
	if err := s.requireEnabled(); err != nil {
		return SearchPlacesResponse{}, err
	}
	if req.RadiusMeters < 0 || req.RadiusMeters > 50000 {
		return SearchPlacesResponse{}, apperr.Validation("radiusMeters must be between 0 and 50000")
	}
	sku := ClassifySearchPlacesSKU(req)
	if err := s.requireProAllowed(sku); err != nil {
		return SearchPlacesResponse{}, err
	}
	if err := s.budgets.Reserve(ctx, sku, 1); err != nil {
		return SearchPlacesResponse{}, err
	}
	return s.client.SearchPlaces(ctx, req)
}

// ComputeRoutes executes a budgeted /v1:computeRoutes call.
func (s *Service) ComputeRoutes(ctx context.Context, req ComputeRoutesRequest) (ComputeRoutesResponse, error) {
	if err := s.requireEnabled(); err != nil {
		return ComputeRoutesResponse{}, err
	}
	sku := ClassifyComputeRoutesSKU(req)
	if err := s.requireProAllowed(sku); err != nil {
		return ComputeRoutesResponse{}, err
	}
	if err := s.budgets.Reserve(ctx, sku, 1); err != nil {
		return ComputeRoutesResponse{}, err
	}
	return s.client.ComputeRoutes(ctx, req)
}

// SearchAlongRoute executes a budgeted Pro /v1:searchAlongRoute call.
func (s *Service) SearchAlongRoute(ctx context.Context, req SearchAlongRouteRequest) (SearchPlacesResponse, error) {
	if err := s.requireEnabled(); err != nil {
		return SearchPlacesResponse{}, err
	}
	if err := s.requireProAllowed(SKUPro); err != nil {
		return SearchPlacesResponse{}, err
	}
	if err := s.budgets.Reserve(ctx, SKUPro, 1); err != nil {
		return SearchPlacesResponse{}, err
	}
	return s.client.SearchAlongRoute(ctx, req)
}

// ComputeCompositeIndex calculates and persists EMAD's non-reversible Customer Value score.
// When IncludeGoogleAggregate is true, raw Google POI counts are staged temporarily in
// ephemeral_google_cache (<=30d) and immediately purged after computing the blended score.
func (s *Service) ComputeCompositeIndex(ctx context.Context, req CompositeIndexRequest) (CompositeIndex, error) {
	if strings.TrimSpace(req.CellID) == "" {
		return CompositeIndex{}, apperr.Validation("cellId is required")
	}
	if req.Bounds.East <= req.Bounds.West || req.Bounds.North <= req.Bounds.South ||
		req.Bounds.West < -180 || req.Bounds.East > 180 || req.Bounds.South < -90 || req.Bounds.North > 90 {
		return CompositeIndex{}, apperr.Validation("valid WGS84 bounds are required")
	}
	profile := req.ProfileVersion
	if profile == "" {
		profile = "civil_infrastructure"
	}
	openMetrics, err := s.repo.QueryOpenAreaMetrics(ctx, req.Bounds)
	if err != nil {
		return CompositeIndex{}, err
	}

	var rawCount *int64
	var rawCacheID string
	var purgedAt *time.Time

	if req.IncludeGoogleAggregate {
		if err := s.requireEnabled(); err != nil {
			return CompositeIndex{}, err
		}
		if err := s.requireProAllowed(SKUAggregatePro); err != nil {
			return CompositeIndex{}, err
		}
		if err := s.budgets.Reserve(ctx, SKUAggregatePro, 1); err != nil {
			return CompositeIndex{}, err
		}
		center, radius := boundsCenterAndRadius(req.Bounds)
		ins, err := s.client.ComputeInsights(ctx, AreaInsightsRequest{
			CircleCenter:  center,
			RadiusMeters:  radius,
			IncludedTypes: req.IncludedTypes,
			OperatingOnly: true,
		})
		if err != nil {
			return CompositeIndex{}, err
		}
		reqHash := hashRequest(req.CellID, profile, fmt.Sprintf("%.5f,%.5f,%.0f", center.Latitude, center.Longitude, radius))
		rawCacheID, err = s.repo.PutEphemeralCache(ctx, "aggregate_poi_count", reqHash, map[string]any{"count": ins.Count}, 24*time.Hour)
		if err != nil {
			return CompositeIndex{}, err
		}
		c := ins.Count
		rawCount = &c
	}

	score, band := ComputeCustomerValueScore(openMetrics, rawCount, profile)

	// Immediately purge the temporary raw Google POI count after computing Customer Value.
	if rawCacheID != "" {
		if err := s.repo.MarkEphemeralPurged(ctx, rawCacheID); err != nil {
			return CompositeIndex{}, err
		}
		now := time.Now().UTC()
		purgedAt = &now
	}

	idx := CompositeIndex{
		CellID:           req.CellID,
		AreaLabel:        req.AreaLabel,
		Bounds:           req.Bounds,
		ProfileVersion:   profile,
		FormulaVersion:   CompositeFormulaVersion,
		CompositeScore:   score,
		ActivityBand:     band,
		HybridBlended:    rawCount != nil,
		OpenMetrics:      openMetrics,
		OpenInputDigests: req.OpenInputDigests,
		RawCountPurgedAt: purgedAt,
	}
	return s.repo.InsertCompositeIndex(ctx, idx, rawCacheID)
}

func (s *Service) ListCompositeIndices(ctx context.Context) ([]CompositeIndex, error) {
	return s.repo.ListCompositeIndices(ctx)
}

func (s *Service) CreateThread(ctx context.Context, req CreateThreadRequest) (ResearchThread, error) {
	return s.repo.CreateThread(ctx, req)
}

func (s *Service) ListThreads(ctx context.Context) ([]ResearchThread, error) {
	return s.repo.ListThreads(ctx)
}

func (s *Service) GetThread(ctx context.Context, threadID string) (ResearchThread, error) {
	return s.repo.GetThreadWithMessages(ctx, threadID)
}

func (s *Service) DeleteThread(ctx context.Context, threadID string) error {
	return s.repo.DeleteThread(ctx, threadID)
}

// AskCopilot executes a strictly tool-bounded bilingual research turn and persists
// the grounded response + mandatory Google Maps source links in the analyst's 2-year thread.
func (s *Service) AskCopilot(ctx context.Context, threadID string, req CopilotAskRequest) (CopilotAskResponse, error) {
	if err := s.requireEnabled(); err != nil {
		return CopilotAskResponse{}, err
	}
	if strings.TrimSpace(req.Prompt) == "" {
		return CopilotAskResponse{}, apperr.Validation("prompt is required")
	}
	if _, err := s.repo.GetThreadWithMessages(ctx, threadID); err != nil {
		return CopilotAskResponse{}, err
	}

	var open OpenAreaMetrics
	if req.StudyBounds != nil {
		open, _ = s.repo.QueryOpenAreaMetrics(ctx, *req.StudyBounds)
	}

	plan, err := s.llm.Plan(ctx, req, open)
	if err != nil {
		return CopilotAskResponse{}, err
	}

	toolCount := 0
	maxTools := s.cfg.MaxToolsPerPrompt
	toolCalls := make([]ToolCallRecord, 0, maxTools)
	skuBreakdown := map[SKU]int{}
	summaries := make([]string, 0, maxTools)
	links := make([]SourceLink, 0)
	contentTokens := make([]string, 0)
	linkedPlaceIDs := make([]string, 0)
	toolWarnings := make([]string, 0)

	// 1. Optional $0 URL resolution if the prompt contains Google Maps links.
	if len(plan.ResolveURLs) > 0 && toolCount < maxTools {
		res, err := s.Resolve(ctx, ResolveRequest{URLs: plan.ResolveURLs})
		if err != nil {
			if strings.Contains(err.Error(), "google_budget_cap_reached") {
				return CopilotAskResponse{}, err
			}
			toolWarnings = append(toolWarnings, "resolve_maps_urls skipped: "+err.Error())
		} else {
			toolCount++
			skuBreakdown[SKUResolution]++
			toolCalls = append(toolCalls, ToolCallRecord{Tool: "resolve_maps_urls", SKU: SKUResolution, Summary: fmt.Sprintf("Resolved %d URL(s)", len(res.Resolved))})
			for _, item := range res.Resolved {
				linkedPlaceIDs = append(linkedPlaceIDs, item.PlaceID)
			}
		}
	}

	// 2. Bounded place search (defaults to Essentials <=5 results unless Pro explicitly enabled & requested).
	if plan.SearchQuery != "" && toolCount < maxTools {
		usePro := req.EnablePro && s.cfg.ProEnabled
		pageSize := 5
		if usePro {
			pageSize = 8
		}
		searchReq := SearchPlacesRequest{
			TextQuery:              plan.SearchQuery,
			LocationBias:           req.StudyCenter,
			PageSize:               pageSize,
			IncludeExtendedDetails: usePro && req.IncludeReviews,
			LanguageCode:           req.LanguageCode,
		}
		res, err := s.SearchPlaces(ctx, searchReq)
		if err != nil {
			return CopilotAskResponse{}, err
		}
		toolCount++
		skuBreakdown[res.SKU]++
		toolCalls = append(toolCalls, ToolCallRecord{Tool: "search_places", SKU: res.SKU, Summary: res.Summary})
		if res.Summary != "" {
			summaries = append(summaries, res.Summary)
		}
		links = append(links, res.SourceLinks...)
		if res.ContentToken != "" {
			contentTokens = append(contentTokens, res.ContentToken)
		}
		for _, p := range res.Places {
			if p.PlaceID != "" {
				linkedPlaceIDs = append(linkedPlaceIDs, p.PlaceID)
			}
		}
	}

	// 3. Optional route calculation + corridor search (strictly inside maxTools budget).
	var retrievalToken string
	if plan.ComputeRoute && toolCount < maxTools {
		useTraffic := req.TrafficAware && req.EnablePro && s.cfg.ProEnabled
		routeRes, err := s.ComputeRoutes(ctx, ComputeRoutesRequest{
			Origin:       req.Origin,
			Destination:  req.Destination,
			TrafficAware: useTraffic,
			LanguageCode: req.LanguageCode,
		})
		if err != nil {
			if strings.Contains(err.Error(), "google_budget_cap_reached") {
				return CopilotAskResponse{}, err
			}
			toolWarnings = append(toolWarnings, "compute_routes failed: "+err.Error())
		} else {
			toolCount++
			skuBreakdown[routeRes.SKU]++
			toolCalls = append(toolCalls, ToolCallRecord{Tool: "compute_routes", SKU: routeRes.SKU, Summary: routeRes.Summary})
			summaries = append(summaries, fmt.Sprintf("Route %s -> %s: %s (%d m)", req.Origin, req.Destination, routeRes.Duration, routeRes.DistanceMeters))
			links = append(links, routeRes.SourceLinks...)
			retrievalToken = routeRes.RetrievalToken
		}
	}
	if plan.SearchAlongRoute && req.EnablePro && s.cfg.ProEnabled && toolCount < maxTools {
		alongRes, err := s.SearchAlongRoute(ctx, SearchAlongRouteRequest{
			TextQuery:      plan.SearchQuery,
			RetrievalToken: retrievalToken,
			Origin:         req.Origin,
			Destination:    req.Destination,
			TrafficAware:   req.TrafficAware,
			LanguageCode:   req.LanguageCode,
		})
		if err != nil {
			if strings.Contains(err.Error(), "google_budget_cap_reached") {
				return CopilotAskResponse{}, err
			}
			toolWarnings = append(toolWarnings, "search_along_route failed: "+err.Error())
		} else {
			toolCount++
			skuBreakdown[alongRes.SKU]++
			toolCalls = append(toolCalls, ToolCallRecord{Tool: "search_along_route", SKU: alongRes.SKU, Summary: alongRes.Summary})
			if alongRes.Summary != "" {
				summaries = append(summaries, alongRes.Summary)
			}
			links = append(links, alongRes.SourceLinks...)
			if alongRes.ContentToken != "" {
				contentTokens = append(contentTokens, alongRes.ContentToken)
			}
		}
	}

	groundedText, err := s.llm.Synthesize(ctx, req, open, summaries, links)
	if err != nil {
		return CopilotAskResponse{}, err
	}

	userMsg, err := s.repo.AppendMessage(ctx, ResearchMessage{
		ThreadID:   threadID,
		Role:       "user",
		PromptText: req.Prompt,
	})
	if err != nil {
		return CopilotAskResponse{}, err
	}
	assistantMsg, err := s.repo.AppendMessage(ctx, ResearchMessage{
		ThreadID:           threadID,
		Role:               "assistant",
		GroundedOutputText: groundedText,
		SourceLinks:        links,
		ToolCalls:          toolCalls,
		SKUBreakdown:       skuBreakdown,
	})
	if err != nil {
		return CopilotAskResponse{}, err
	}

	return CopilotAskResponse{
		ThreadID:      threadID,
		UserMessage:   userMsg,
		Assistant:     assistantMsg,
		ContentTokens: contentTokens,
		TokenTTLSec:   600,
		Attribution:   "Google Maps",
		ToolWarnings:  toolWarnings,
		CleanRoomHint: CleanRoomHint{
			StudyBounds:    req.StudyBounds,
			StudyCenter:    req.StudyCenter,
			LinkedPlaceIDs: linkedPlaceIDs,
			Reminder:       "Verify physical facts using EMAD primary evidence (Sentinel-2, OSM/Overture, FIRMS/USGS) before authoring an assessment; do not copy raw Google Maps text.",
		},
	}, nil
}
