package artifacts

import (
	"fmt"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/httpx"
	"github.com/go-chi/chi/v5"
	"io"
	"net/http"
	"os"
	"strconv"
)

type Handler struct{ Service *Service }

func (h Handler) Mount(r chi.Router) {
	r.Post("/artifacts", func(w http.ResponseWriter, r *http.Request) {
		var in Input
		if e := httpx.DecodeJSON(r, &in); e != nil {
			httpx.Error(w, e)
			return
		}
		a, e := h.Service.Reserve(r.Context(), in)
		if e != nil {
			httpx.Error(w, e)
			return
		}
		httpx.JSON(w, 201, a)
	})
	r.Get("/artifacts/{id}", func(w http.ResponseWriter, r *http.Request) {
		a, e := h.Service.Get(r.Context(), chi.URLParam(r, "id"))
		if e != nil {
			httpx.Error(w, e)
			return
		}
		httpx.JSON(w, 200, a)
	})
	r.Put("/artifacts/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		if r.ContentLength > MaxBytes {
			if r.ContentLength > MaxRasterBytes {
				httpx.Error(w, apperr.Validation("artifact exceeds raster byte limit"))
				return
			}
			spool, e := os.CreateTemp("", "emad-raster-upload-*")
			if e != nil {
				httpx.Error(w, apperr.Conflict("upload spool unavailable"))
				return
			}
			defer func() {
				_ = spool.Close()
				_ = os.Remove(spool.Name())
			}()
			n, e := io.Copy(spool, http.MaxBytesReader(w, r.Body, MaxRasterBytes))
			if e != nil {
				httpx.Error(w, apperr.Validation("artifact exceeds byte limit"))
				return
			}
			a, e := h.Service.UploadStream(r.Context(), id, spool, n)
			if e != nil {
				httpx.Error(w, e)
				return
			}
			httpx.JSON(w, 200, a)
			return
		}
		b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, MaxBytes))
		if e != nil {
			httpx.Error(w, apperr.Validation("artifact exceeds byte limit"))
			return
		}
		a, e := h.Service.Upload(r.Context(), id, b)
		if e != nil {
			httpx.Error(w, e)
			return
		}
		httpx.JSON(w, 200, a)
	})
	r.Get("/artifacts/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		id := chi.URLParam(r, "id")
		requestedRange := r.Header.Get("Range")
		if requestedRange != "" {
			meta, e := h.Service.Ready(r.Context(), id)
			if e != nil {
				httpx.Error(w, e)
				return
			}
			tag := `"` + meta.SHA256 + `"`
			if validator := r.Header.Get("If-Range"); validator != "" && validator != tag {
				requestedRange = ""
			}
			part, err := ParseByteRange(requestedRange, meta.Bytes)
			if err != nil {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", meta.Bytes))
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return
			}
			a, rc, e := h.Service.OpenRange(r.Context(), id, part)
			if e != nil {
				httpx.Error(w, e)
				return
			}
			defer rc.Close()
			w.Header().Set("Content-Type", a.MediaType)
			w.Header().Set("Content-Disposition", `attachment; filename="`+a.ID+`"`)
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("ETag", tag)
			w.Header().Set("Accept-Ranges", "bytes")
			length, status := a.Bytes, http.StatusOK
			if part != nil {
				length, status = part.End-part.Start+1, http.StatusPartialContent
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", part.Start, part.End, a.Bytes))
			}
			w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
			w.WriteHeader(status)
			_, _ = io.CopyN(w, rc, length)
			return
		}
		a, b, e := h.Service.Read(r.Context(), id)
		if e != nil {
			httpx.Error(w, e)
			return
		}
		w.Header().Set("Content-Type", a.MediaType)
		w.Header().Set("Content-Disposition", `attachment; filename="`+a.ID+`"`)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("ETag", `"`+a.SHA256+`"`)
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
		w.WriteHeader(200)
		_, _ = w.Write(b)
	})
	r.Delete("/artifacts/{id}", func(w http.ResponseWriter, r *http.Request) {
		if e := h.Service.Delete(r.Context(), chi.URLParam(r, "id")); e != nil {
			httpx.Error(w, e)
			return
		}
		httpx.NoContent(w)
	})
}
