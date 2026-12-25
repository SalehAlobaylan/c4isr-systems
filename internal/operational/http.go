package operational

import (
	"net/http"
	"strconv"

	"github.com/SalehAlobaylan/c4isr-systems/internal/alerts"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/httpx"
	"github.com/go-chi/chi/v5"
)

type Handler struct {
	Service *Service
}

func NewHandler(s *Service) *Handler { return &Handler{Service: s} }

func operationalAlertDTO(a alerts.Alert) map[string]any {
	return map[string]any{
		"id":              a.ID,
		"type":            a.Type,
		"title":           a.Title,
		"message":         a.Message,
		"severity":        string(a.Severity),
		"state":           string(a.State),
		"createdAt":       a.CreatedAt,
		"sourceReference": a.SourceReference,
	}
}

func (h *Handler) Mount(r chi.Router) {
	if h == nil || h.Service == nil {
		return
	}
	r.Route("/operational", func(r chi.Router) {
		r.Get("/summary", func(w http.ResponseWriter, r *http.Request) {
			out, err := h.Service.Summary(r.Context())
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Get("/runs", func(w http.ResponseWriter, r *http.Request) {
			kind := r.URL.Query().Get("kind")
			limit := 20
			if raw := r.URL.Query().Get("limit"); raw != "" {
				if n, err := strconv.Atoi(raw); err == nil {
					limit = n
				}
			}
			items, err := h.Service.ListRuns(r.Context(), kind, limit)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
		})

		r.Post("/geofences/seed", func(w http.ResponseWriter, r *http.Request) {
			if err := requirePublic(r.Context()); err != nil {
				httpx.Error(w, err)
				return
			}
			zones, err := h.Service.EnsureProtectionGeofences(r.Context())
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": zones, "total": len(zones)})
		})

		r.Get("/alerts", func(w http.ResponseWriter, r *http.Request) {
			if err := requirePublic(r.Context()); err != nil {
				httpx.Error(w, err)
				return
			}
			if h.Service.Alerts == nil {
				httpx.JSON(w, http.StatusOK, map[string]any{"items": []any{}, "total": 0})
				return
			}
			items, total, err := h.Service.Alerts.List(access.Projection(r.Context()), alerts.ListFilter{}, 50, 0)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			dtos := make([]map[string]any, 0, len(items))
			for _, it := range items {
				dtos = append(dtos, operationalAlertDTO(it))
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": dtos, "total": total})
		})

		r.Post("/alerts/{id}/acknowledge", func(w http.ResponseWriter, r *http.Request) {
			if err := requirePublic(r.Context()); err != nil {
				httpx.Error(w, err)
				return
			}
			if h.Service.Alerts == nil {
				httpx.JSON(w, http.StatusOK, map[string]any{"ok": true})
				return
			}
			p, _, _ := access.From(r.Context())
			actor := p.ID
			if actor == "" {
				actor = "operator:public"
			}
			updated, err := h.Service.Alerts.Acknowledge(access.Projection(r.Context()), chi.URLParam(r, "id"), actor)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, operationalAlertDTO(updated))
		})

		r.Post("/alerts/{id}/resolve", func(w http.ResponseWriter, r *http.Request) {
			if err := requirePublic(r.Context()); err != nil {
				httpx.Error(w, err)
				return
			}
			if h.Service.Alerts == nil {
				httpx.JSON(w, http.StatusOK, map[string]any{"ok": true})
				return
			}
			p, _, _ := access.From(r.Context())
			actor := p.ID
			if actor == "" {
				actor = "operator:public"
			}
			updated, err := h.Service.Alerts.Resolve(access.Projection(r.Context()), chi.URLParam(r, "id"), actor)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, operationalAlertDTO(updated))
		})

		r.Get("/watchboxes", func(w http.ResponseWriter, r *http.Request) {
			items, err := h.Service.ListWatchboxes(r.Context())
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
		})

		r.Post("/watchboxes", func(w http.ResponseWriter, r *http.Request) {
			var in CreateWatchboxInput
			if err := httpx.DecodeJSON(r, &in); err != nil {
				httpx.Error(w, err)
				return
			}
			wb, err := h.Service.CreateWatchbox(r.Context(), in)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusCreated, wb)
		})

		r.Post("/watchboxes/{id}/coverage", func(w http.ResponseWriter, r *http.Request) {
			var in RecordCoverageInput
			if err := httpx.DecodeJSON(r, &in); err != nil {
				httpx.Error(w, err)
				return
			}
			cov, err := h.Service.RecordCoverageWindow(r.Context(), chi.URLParam(r, "id"), in)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusCreated, cov)
		})

		r.Post("/watchboxes/{id}/arm-swath", func(w http.ResponseWriter, r *http.Request) {
			out, err := h.Service.ArmSwathBurst(r.Context(), chi.URLParam(r, "id"))
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Post("/watchboxes/{id}/mode", func(w http.ResponseWriter, r *http.Request) {
			var body struct {
				Mode string `json:"mode"`
			}
			if err := httpx.DecodeJSON(r, &body); err != nil {
				httpx.Error(w, err)
				return
			}
			wb, err := h.Service.SetWatchboxMode(r.Context(), chi.URLParam(r, "id"), body.Mode)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, wb)
		})

		r.Post("/road-triage/verdicts", func(w http.ResponseWriter, r *http.Request) {
			var in RecordRoadVerdictInput
			if err := httpx.DecodeJSON(r, &in); err != nil {
				httpx.Error(w, err)
				return
			}
			out, err := h.Service.RecordRoadVerdict(r.Context(), in)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusCreated, out)
		})

		r.Post("/road-triage/run", func(w http.ResponseWriter, r *http.Request) {
			var req RoadTriageRequest
			_ = httpx.DecodeJSON(r, &req)
			run, err := h.Service.RunRoadTriage(r.Context(), req)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, run)
		})
		r.Get("/road-triage/latest", func(w http.ResponseWriter, r *http.Request) {
			run, err := h.Service.GetLatestRun(r.Context(), "road_triage")
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"run": run})
		})

		r.Post("/maritime-mda/run", func(w http.ResponseWriter, r *http.Request) {
			var req MaritimeMDARequest
			_ = httpx.DecodeJSON(r, &req)
			run, err := h.Service.RunMaritimeMDA(r.Context(), req)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, run)
		})
		r.Get("/maritime-mda/latest", func(w http.ResponseWriter, r *http.Request) {
			run, err := h.Service.GetLatestRun(r.Context(), "maritime_mda")
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"run": run})
		})

		r.Post("/oil-slick/run", func(w http.ResponseWriter, r *http.Request) {
			var req OilSlickRequest
			_ = httpx.DecodeJSON(r, &req)
			run, err := h.Service.RunOilSlick(r.Context(), req)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, run)
		})
		r.Get("/oil-slick/latest", func(w http.ResponseWriter, r *http.Request) {
			run, err := h.Service.GetLatestRun(r.Context(), "oil_slick")
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"run": run})
		})

		r.Post("/desert-mobility/run", func(w http.ResponseWriter, r *http.Request) {
			var req DesertMobilityRequest
			_ = httpx.DecodeJSON(r, &req)
			run, err := h.Service.RunDesertMobility(r.Context(), req)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, run)
		})
		r.Get("/desert-mobility/latest", func(w http.ResponseWriter, r *http.Request) {
			run, err := h.Service.GetLatestRun(r.Context(), "desert_mobility")
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"run": run})
		})

		r.Post("/gnss-ew/run", func(w http.ResponseWriter, r *http.Request) {
			var req GNSSEWRequest
			_ = httpx.DecodeJSON(r, &req)
			run, err := h.Service.RunGNSSEW(r.Context(), req)
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, run)
		})
		r.Get("/gnss-ew/cells", func(w http.ResponseWriter, r *http.Request) {
			items, err := h.Service.ListGNSSCells(r.Context())
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
		})

		r.Post("/tip-and-cue/run", func(w http.ResponseWriter, r *http.Request) {
			out, err := h.Service.RunTipAndCue(r.Context())
			if err != nil {
				httpx.Error(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})
	})
}
