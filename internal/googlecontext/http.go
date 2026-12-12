package googlecontext

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/access"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/httpx"
	"github.com/go-chi/chi/v5"
)

// Handler exposes /api/v1/google-context/* endpoints.
type Handler struct {
	svc *Service
}

// NewHandler creates the HTTP transport handler for the Google Context sidecar.
func NewHandler(svc *Service) *Handler {
	return &Handler{svc: svc}
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256*1024))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		httpx.Error(w, apperr.Validation("invalid JSON request body"))
		return false
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		httpx.Error(w, apperr.Validation("trailing data in JSON request body"))
		return false
	}
	return true
}

func writeErr(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrDisabled) {
		httpx.JSON(w, http.StatusNotImplemented, map[string]any{
			"code":    "google_context_disabled",
			"message": ErrDisabled.Message,
		})
		return
	}
	httpx.Error(w, err)
}

// Mount registers all /google-context routes under /api/v1.
func (h *Handler) Mount(r chi.Router) {
	r.Route("/google-context", func(r chi.Router) {
		r.Get("/status", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			out, err := h.svc.Status(r.Context())
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Get("/links", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			items, err := h.svc.ListExternalLinks(r.Context(), r.URL.Query().Get("targetKind"), r.URL.Query().Get("targetId"))
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
		})

		r.Delete("/links/{id}", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			if err := h.svc.DeleteExternalLink(r.Context(), chi.URLParam(r, "id")); err != nil {
				writeErr(w, err)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		})

		r.Post("/resolve", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			var req ResolveRequest
			if !decodeJSON(w, r, &req) {
				return
			}
			out, err := h.svc.Resolve(r.Context(), req)
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Post("/search-places", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			var req SearchPlacesRequest
			if !decodeJSON(w, r, &req) {
				return
			}
			out, err := h.svc.SearchPlaces(r.Context(), req)
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Post("/routes", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			var req ComputeRoutesRequest
			if !decodeJSON(w, r, &req) {
				return
			}
			out, err := h.svc.ComputeRoutes(r.Context(), req)
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Post("/search-along-route", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			var req SearchAlongRouteRequest
			if !decodeJSON(w, r, &req) {
				return
			}
			out, err := h.svc.SearchAlongRoute(r.Context(), req)
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Get("/composite-indices", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			items, err := h.svc.ListCompositeIndices(r.Context())
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
		})

		r.Post("/composite-indices", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			var req CompositeIndexRequest
			if !decodeJSON(w, r, &req) {
				return
			}
			out, err := h.svc.ComputeCompositeIndex(r.Context(), req)
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusCreated, out)
		})

		r.Get("/threads", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			items, err := h.svc.ListThreads(r.Context())
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
		})

		r.Post("/threads", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			var req CreateThreadRequest
			if !decodeJSON(w, r, &req) {
				return
			}
			out, err := h.svc.CreateThread(r.Context(), req)
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusCreated, out)
		})

		r.Get("/threads/{id}", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			out, err := h.svc.GetThread(r.Context(), chi.URLParam(r, "id"))
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusOK, out)
		})

		r.Post("/threads/{id}/messages", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			var req CopilotAskRequest
			if !decodeJSON(w, r, &req) {
				return
			}
			out, err := h.svc.AskCopilot(r.Context(), chi.URLParam(r, "id"), req)
			if err != nil {
				writeErr(w, err)
				return
			}
			httpx.JSON(w, http.StatusCreated, out)
		})

		r.Delete("/threads/{id}", func(w http.ResponseWriter, r *http.Request) {
			if err := access.Require(r.Context(), "operational.read"); err != nil {
				httpx.Error(w, err)
				return
			}
			if err := h.svc.DeleteThread(r.Context(), chi.URLParam(r, "id")); err != nil {
				writeErr(w, err)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		})
	})
}
