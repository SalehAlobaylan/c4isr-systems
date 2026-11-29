package geoenv

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/SalehAlobaylan/c4isr-systems/internal/platform/apperr"
)

func TestFloodProductsSelectsSourceVersionsAtCutoff(t *testing.T) {
	const raw = `{"count":1,"next":null,"results":[{"code":"EMSR761","category":"Flood","sensitive":false,"aois":[{"number":1,"name":"Dresden","products":[
	{"id":10,"type":"DEL","activationCode":"EMSR761","aoiNumber":1,"monitoringNumber":0,"version":{"uuid":"version-earlier","number":2,"statusCode":"F","deliveryTime":"2024-09-20T13:13:21.7"},"images":[{"uuid":"image-1","sensorName":"Radar","acquisitionTime":"2024-09-20T05:00:00"}]},
	{"id":11,"type":"GRA","activationCode":"EMSR761","aoiNumber":1,"monitoringNumber":1,"version":{"uuid":"version-later","number":1,"statusCode":"F","deliveryTime":"2024-09-21T05:29:29Z"},"images":[]}
	]}]}]}`
	before := time.Date(2024, 9, 20, 13, 13, 21, 0, time.UTC)
	out, err := summarizeFloodProducts([]byte(raw), "EMSR761", before)
	if err != nil || len(out.Products) != 0 || out.Products == nil {
		t.Fatalf("earlier view should have an empty product list: %+v, %v", out, err)
	}
	out, err = summarizeFloodProducts([]byte(raw), "EMSR761", before.Add(time.Second))
	if err != nil || len(out.Products) != 1 {
		t.Fatalf("expected one delivered version: %+v, %v", out, err)
	}
	first := out.Products[0]
	if first.VersionNumber != 2 || first.SourceImages[0].AcquisitionAt == nil ||
		first.SourceImages[0].AcquisitionAt.Hour() != 5 || out.VersionCoverage != "versions-in-supplied-response" {
		t.Fatalf("provider delivery and acquisition semantics were lost: %+v", out)
	}
	if _, err := summarizeFloodProducts([]byte(raw), "EMSR000", before); err == nil {
		t.Fatal("a different activation must be refused")
	}
	if _, err := summarizeFloodProducts([]byte(`{"count":1,"next":"next","results":[{}]}`), "EMSR761", before); err == nil {
		t.Fatal("a partial response must be refused")
	}
}

func TestFloodProductsSingleCutoffOmitsBaselineFields(t *testing.T) {
	const raw = `{"count":1,"next":null,"results":[{"code":"EMSR761","category":"Flood","sensitive":false,"aois":[{"number":1,"name":"Dresden","products":[
	{"id":10,"type":"DEL","activationCode":"EMSR761","aoiNumber":1,"monitoringNumber":0,"version":{"uuid":"version-earlier","number":2,"statusCode":"F","deliveryTime":"2024-09-20T13:13:21.7"},"images":[]}
	]}]}]}`
	for _, cutoff := range []time.Time{
		time.Date(2024, 9, 20, 13, 13, 21, 0, time.UTC),
		time.Date(2024, 9, 20, 13, 13, 22, 0, time.UTC),
	} {
		out, err := summarizeFloodProducts([]byte(raw), "EMSR761", cutoff)
		if err != nil {
			t.Fatalf("unexpected error for cutoff %s: %v", cutoff, err)
		}
		if out.BaselineCutoff != nil || out.BaselineVersionIDs != nil {
			t.Fatalf("single-cutoff output must leave baseline fields nil: %+v", out)
		}
		encoded, err := json.Marshal(out)
		if err != nil {
			t.Fatalf("marshal failed: %v", err)
		}
		var payload map[string]any
		if err := json.Unmarshal(encoded, &payload); err != nil {
			t.Fatalf("unmarshal failed: %v", err)
		}
		if _, exists := payload["baselineCutoff"]; exists {
			t.Fatalf("single-cutoff JSON must omit baselineCutoff: %s", encoded)
		}
		if _, exists := payload["baselineVersionIds"]; exists {
			t.Fatalf("single-cutoff JSON must omit baselineVersionIds: %s", encoded)
		}
	}
}

func TestFloodProductsTwoCutoffsBaselineEvaluation(t *testing.T) {
	const raw = `{"count":1,"next":null,"results":[{"code":"EMSR761","category":"Flood","sensitive":false,"aois":[{"number":1,"name":"Dresden","products":[
	{"id":13,"type":"GRA","activationCode":"EMSR761","aoiNumber":1,"monitoringNumber":2,"version":{"uuid":"version-after-b","number":1,"statusCode":"F","deliveryTime":"2024-09-22T00:00:00Z"},"images":[]},
	{"id":11,"type":"GRA","activationCode":"EMSR761","aoiNumber":1,"monitoringNumber":1,"version":{"uuid":"version-later","number":1,"statusCode":"F","deliveryTime":"2024-09-21T05:29:29Z"},"images":[]},
	{"id":10,"type":"DEL","activationCode":"EMSR761","aoiNumber":1,"monitoringNumber":0,"version":{"uuid":"version-b-tie","number":2,"statusCode":"F","deliveryTime":"2024-09-20T13:13:21.7"},"images":[]},
	{"id":9,"type":"DEL","activationCode":"EMSR761","aoiNumber":1,"monitoringNumber":0,"version":{"uuid":"version-a-tie","number":1,"statusCode":"F","deliveryTime":"2024-09-20T13:13:21.7"},"images":[]}
	]}]}]}`

	assertOrderedSubset := func(t *testing.T, out floodProducts) {
		t.Helper()
		if out.BaselineVersionIDs == nil {
			t.Fatal("baselineVersionIds must be non-nil when baselineCutoff is set")
		}
		productIDs := make([]string, len(out.Products))
		for i, p := range out.Products {
			productIDs[i] = p.VersionID
		}
		idx := 0
		for _, id := range *out.BaselineVersionIDs {
			found := false
			for idx < len(productIDs) {
				if productIDs[idx] == id {
					found = true
					idx++
					break
				}
				idx++
			}
			if !found {
				t.Fatalf("baselineVersionIds %v is not an ordered subset of products %v", *out.BaselineVersionIDs, productIDs)
			}
		}
	}

	t.Run("baseline just before delivery serializes empty array", func(t *testing.T) {
		cutoffA := time.Date(2024, 9, 20, 13, 13, 21, 0, time.UTC)
		cutoffB := time.Date(2024, 9, 20, 13, 13, 22, 0, time.UTC)
		out, err := summarizeFloodProductsWithBaseline([]byte(raw), "EMSR761", cutoffB, &cutoffA)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if out.BaselineCutoff == nil || !out.BaselineCutoff.Equal(cutoffA) || out.BaselineCutoff.Location() != time.UTC {
			t.Fatalf("unexpected baselineCutoff: %+v", out.BaselineCutoff)
		}
		if out.BaselineVersionIDs == nil || len(*out.BaselineVersionIDs) != 0 {
			t.Fatalf("expected empty baselineVersionIds, got %+v", out.BaselineVersionIDs)
		}
		if len(out.Products) != 2 || out.Products[0].VersionID != "version-a-tie" || out.Products[1].VersionID != "version-b-tie" {
			t.Fatalf("expected sorted delivered versions at cutoff B, got %+v", out.Products)
		}
		assertOrderedSubset(t, out)

		encoded, err := json.Marshal(out)
		if err != nil {
			t.Fatalf("marshal failed: %v", err)
		}
		var payload map[string]json.RawMessage
		if err := json.Unmarshal(encoded, &payload); err != nil {
			t.Fatalf("unmarshal failed: %v", err)
		}
		if string(payload["baselineVersionIds"]) != "[]" {
			t.Fatalf("empty baseline must serialize as [], got %s", payload["baselineVersionIds"])
		}
		if string(payload["baselineCutoff"]) != `"2024-09-20T13:13:21Z"` {
			t.Fatalf("unexpected baselineCutoff JSON: %s", payload["baselineCutoff"])
		}
	})

	t.Run("exact delivery boundary inclusion and UTC normalization", func(t *testing.T) {
		plusTwo := time.FixedZone("UTC+2", 2*3600)
		cutoffA := time.Date(2024, 9, 20, 15, 13, 21, 700_000_000, plusTwo)
		cutoffB := time.Date(2024, 9, 21, 5, 29, 29, 0, time.UTC)
		out, err := summarizeFloodProductsWithBaseline([]byte(raw), "EMSR761", cutoffB, &cutoffA)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if out.BaselineCutoff == nil || !out.BaselineCutoff.Equal(cutoffA) || out.BaselineCutoff.Location() != time.UTC {
			t.Fatalf("baselineCutoff must be normalized to UTC: %+v", out.BaselineCutoff)
		}
		wantProducts := []string{"version-a-tie", "version-b-tie", "version-later"}
		gotProducts := make([]string, len(out.Products))
		for i, p := range out.Products {
			gotProducts[i] = p.VersionID
		}
		if !slices.Equal(gotProducts, wantProducts) {
			t.Fatalf("products = %v, want %v", gotProducts, wantProducts)
		}
		wantBaseline := []string{"version-a-tie", "version-b-tie"}
		if out.BaselineVersionIDs == nil || !slices.Equal(*out.BaselineVersionIDs, wantBaseline) {
			t.Fatalf("baselineVersionIds = %+v, want %v", out.BaselineVersionIDs, wantBaseline)
		}
		assertOrderedSubset(t, out)
	})

	t.Run("equal cutoffs include identical sorted versions", func(t *testing.T) {
		same := time.Date(2024, 9, 21, 5, 29, 29, 0, time.UTC)
		out, err := summarizeFloodProductsWithBaseline([]byte(raw), "EMSR761", same, &same)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if out.BaselineCutoff == nil || !out.BaselineCutoff.Equal(out.Cutoff) {
			t.Fatalf("equal cutoffs should match: cutoff=%v baseline=%v", out.Cutoff, out.BaselineCutoff)
		}
		want := []string{"version-a-tie", "version-b-tie", "version-later"}
		if out.BaselineVersionIDs == nil || !slices.Equal(*out.BaselineVersionIDs, want) {
			t.Fatalf("baselineVersionIds = %+v, want %v", out.BaselineVersionIDs, want)
		}
		assertOrderedSubset(t, out)

		emptyCutoff := time.Date(2024, 9, 20, 0, 0, 0, 0, time.UTC)
		emptyOut, err := summarizeFloodProductsWithBaseline([]byte(raw), "EMSR761", emptyCutoff, &emptyCutoff)
		if err != nil {
			t.Fatalf("unexpected error for empty equal cutoffs: %v", err)
		}
		if len(emptyOut.Products) != 0 || emptyOut.BaselineVersionIDs == nil || len(*emptyOut.BaselineVersionIDs) != 0 {
			t.Fatalf("expected empty products and non-nil empty baselineVersionIds: %+v", emptyOut)
		}
		encoded, err := json.Marshal(emptyOut)
		if err != nil {
			t.Fatalf("marshal failed: %v", err)
		}
		var payload map[string]json.RawMessage
		if err := json.Unmarshal(encoded, &payload); err != nil {
			t.Fatalf("unmarshal failed: %v", err)
		}
		if string(payload["products"]) != "[]" || string(payload["baselineVersionIds"]) != "[]" {
			t.Fatalf("expected empty JSON arrays, got %s", encoded)
		}
	})

	t.Run("baseline after cutoff rejected by summarizer", func(t *testing.T) {
		cutoffA := time.Date(2024, 9, 21, 5, 29, 30, 0, time.UTC)
		cutoffB := time.Date(2024, 9, 21, 5, 29, 29, 0, time.UTC)
		_, err := summarizeFloodProductsWithBaseline([]byte(raw), "EMSR761", cutoffB, &cutoffA)
		if !apperr.Is(err, apperr.CodeValidation) {
			t.Fatalf("expected validation error, got %v", err)
		}
	})
}

func TestReviewFloodProductsBaselineValidation(t *testing.T) {
	now := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	t.Run("parseFloodReviewQuery accepts omitted, empty, earlier, and equal baselines", func(t *testing.T) {
		for _, tc := range []struct {
			name         string
			params       url.Values
			wantBaseline *time.Time
		}{
			{
				name:   "omitted",
				params: url.Values{"activation": {"EMSR761"}, "knownAt": {"2024-09-21T05:29:29Z"}},
			},
			{
				name:   "empty",
				params: url.Values{"activation": {"EMSR761"}, "knownAt": {"2024-09-21T05:29:29Z"}, "baselineKnownAt": {""}},
			},
			{
				name: "earlier with offset",
				params: url.Values{
					"activation":      {"EMSR761"},
					"knownAt":         {"2024-09-21T05:29:29Z"},
					"baselineKnownAt": {"2024-09-20T15:13:21.7+02:00"},
				},
				wantBaseline: func() *time.Time { v := time.Date(2024, 9, 20, 13, 13, 21, 700_000_000, time.UTC); return &v }(),
			},
			{
				name: "equal instant across offsets",
				params: url.Values{
					"activation":      {"EMSR761"},
					"knownAt":         {"2024-09-21T05:29:29Z"},
					"baselineKnownAt": {"2024-09-21T07:29:29+02:00"},
				},
				wantBaseline: func() *time.Time { v := time.Date(2024, 9, 21, 5, 29, 29, 0, time.UTC); return &v }(),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				activation, _, baseline, err := parseFloodReviewQuery(tc.params, now)
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				if activation != "EMSR761" {
					t.Fatalf("activation = %q, want EMSR761", activation)
				}
				if tc.wantBaseline == nil {
					if baseline != nil {
						t.Fatalf("expected nil baseline, got %v", baseline)
					}
					return
				}
				if baseline == nil || !baseline.Equal(*tc.wantBaseline) || baseline.Location() != time.UTC {
					t.Fatalf("baseline = %v, want %v UTC", baseline, tc.wantBaseline)
				}
			})
		}
	})

	t.Run("handler rejects invalid baselineKnownAt values", func(t *testing.T) {
		future := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
		for _, tc := range []struct {
			name     string
			knownAt  string
			baseline string
		}{
			{
				name:     "malformed timestamp",
				knownAt:  "2024-09-21T05:29:29Z",
				baseline: "not-a-timestamp",
			},
			{
				name:     "missing UTC offset",
				knownAt:  "2024-09-21T05:29:29Z",
				baseline: "2024-09-20T13:13:21",
			},
			{
				name:     "whitespace only",
				knownAt:  "2024-09-21T05:29:29Z",
				baseline: "   ",
			},
			{
				name:     "future baseline",
				knownAt:  "2024-09-21T05:29:29Z",
				baseline: future,
			},
			{
				name:     "baseline after knownAt",
				knownAt:  "2024-09-20T13:13:21Z",
				baseline: "2024-09-20T13:13:22Z",
			},
			{
				name:     "baseline after knownAt with timezone offset",
				knownAt:  "2024-09-20T13:13:21Z",
				baseline: "2024-09-20T15:13:22+02:00",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				params := url.Values{
					"activation":      {"EMSR761"},
					"knownAt":         {tc.knownAt},
					"baselineKnownAt": {tc.baseline},
				}
				req := httptest.NewRequest(http.MethodPost, "/api/v1/environment-releases/rel-1/flood-mapping?"+params.Encode(), nil)
				rec := httptest.NewRecorder()
				(Service{}).reviewFloodProducts(rec, req)
				if rec.Code != http.StatusBadRequest {
					t.Fatalf("status = %d, want %d; body=%s", rec.Code, http.StatusBadRequest, rec.Body.String())
				}
				var body struct {
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
					t.Fatalf("decode error body: %v (raw=%s)", err, rec.Body.String())
				}
				if body.Error.Code != string(apperr.CodeValidation) {
					t.Fatalf("error.code = %q, want %q", body.Error.Code, apperr.CodeValidation)
				}
			})
		}
	})
}

func TestRadarOutagesReportsUnknownEndAndAvailability(t *testing.T) {
	const raw = `{"success":true,"result":{"annotations":[
	{"id":"ongoing","eventType":"OUTAGE","locations":["SA"],"startDate":"2024-09-20T01:00:00Z","endDate":null,"outage":{"outageType":"REGIONAL"}},
	{"id":"boundary","eventType":"OUTAGE","locations":["SA"],"startDate":"2024-09-19T01:00:00Z","endDate":"2024-09-20T00:00:00Z","outage":{"outageType":"NATIONWIDE"}},
	{"id":"other-country","eventType":"OUTAGE","locations":["BE"],"startDate":"2024-09-20T00:00:00Z","outage":{"outageType":"REGIONAL"}},
	{"id":"other-event","eventType":"ANOMALY","locations":["SA"]}
	]}}`
	from := time.Date(2024, 9, 20, 0, 0, 0, 0, time.UTC)
	out, err := summarizeRadarOutages([]byte(raw), "SA", from, from.Add(24*time.Hour))
	if err != nil || len(out.Annotations) != 1 || out.Annotations[0].ID != "ongoing" {
		t.Fatalf("expected one overlapping outage: %+v, %v", out, err)
	}
	if out.AvailabilityAt != nil || out.Annotations[0].EndAt != nil {
		t.Fatalf("source did not establish availability or an end: %+v", out)
	}
	if _, err := summarizeRadarOutages([]byte(`{"success":false,"result":{"annotations":[]}}`), "SA", from, from.Add(time.Hour)); err == nil {
		t.Fatal("provider failure must not become an empty result")
	}
}
