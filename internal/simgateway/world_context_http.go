package simgateway

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/httpx"
	"github.com/go-chi/chi/v5"
)

func (s *Service) handleWorldContextPreview(w http.ResponseWriter, r *http.Request) {
	var req WorldContextRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.Error(w, err)
		return
	}
	if strings.TrimSpace(req.EnvironmentID) == "" {
		req.EnvironmentID = "riyadh-observation-v1"
	}
	bundle, err := s.World.Assemble(r.Context(), req)
	if err != nil {
		httpx.Error(w, apperr.BadRequest(err.Error()))
		return
	}
	httpx.JSON(w, http.StatusOK, WorldContextPreviewResponse{
		Bundle:           bundle,
		Provenance:       SummarizeWorldBundle(bundle),
		Overlay:          BuildWorldOverlayGeoJSON(bundle),
		GatewayConnected: true,
	})
}

func (s *Service) handleListWorldSnapshots(w http.ResponseWriter, r *http.Request) {
	envID := strings.TrimSpace(r.URL.Query().Get("environmentId"))
	snaps := s.Store.ListWorldSnapshots(r.Context(), envID)
	httpx.JSON(w, http.StatusOK, map[string]any{"snapshots": snaps})
}

func (s *Service) handleCreateWorldSnapshot(w http.ResponseWriter, r *http.Request) {
	var req WorldContextRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.Error(w, err)
		return
	}
	if strings.TrimSpace(req.EnvironmentID) == "" {
		req.EnvironmentID = "riyadh-observation-v1"
	}
	bundle, err := s.World.Assemble(r.Context(), req)
	if err != nil {
		httpx.Error(w, apperr.BadRequest(err.Error()))
		return
	}
	rec := s.Store.SaveWorldSnapshot(r.Context(), bundle, req.Title, httpx.GetOperatorID(r.Context()))
	httpx.JSON(w, http.StatusCreated, rec)
}

func (s *Service) handleGetWorldSnapshot(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	rec, ok := s.Store.GetWorldSnapshot(r.Context(), id)
	if !ok {
		httpx.Error(w, apperr.NotFound("world context snapshot", id))
		return
	}
	httpx.JSON(w, http.StatusOK, rec)
}

// handleWorldEnrichedPOST resolves any requested worldContext into an immutable
// WorldContextBundle before forwarding a POST payload to the Python worker.
func (s *Service) handleWorldEnrichedPOST(targetPath string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, 4*1024*1024))
		if err != nil {
			httpx.Error(w, apperr.BadRequest("failed to read request body"))
			return
		}
		forwardBody := body
		if len(body) > 0 && s.World != nil {
			var payload map[string]any
			if json.Unmarshal(body, &payload) == nil && payload != nil {
				envID, _ := payload["environmentId"].(string)
				if bundle, _, _ := s.World.ResolveForPayload(r.Context(), envID, payload); bundle != nil {
					payload["worldContextBundle"] = bundle
					if enriched, mErr := json.Marshal(payload); mErr == nil {
						forwardBody = enriched
					}
				}
			}
		}
		st, ctype, raw, err := s.Worker.Do(r.Context(), "POST", targetPath, forwardBody)
		if err != nil {
			httpx.Error(w, apperr.New(apperr.CodeInternal, "simulation compute worker unavailable: "+err.Error()))
			return
		}
		if ctype == "" {
			ctype = "application/json; charset=utf-8"
		}
		w.Header().Set("Content-Type", ctype)
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(st)
		_, _ = w.Write(raw)
	}
}
