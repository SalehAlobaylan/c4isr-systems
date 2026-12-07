package reference

import (
	"strings"
	"testing"
)

func TestReferenceTileQuerySimplifiesOverviewZoomsOnly(t *testing.T) {
	low := referenceTileQuery(9)
	if !strings.Contains(low, "ST_SimplifyPreserveTopology") {
		t.Fatalf("expected overview zoom to simplify geometry: %s", low)
	}
	high := referenceTileQuery(12)
	if strings.Contains(high, "ST_SimplifyPreserveTopology") {
		t.Fatalf("expected zoom >= 12 to preserve full vertex geometry: %s", high)
	}
}

func TestReferenceTileETagOrderIndependentAcrossDatasets(t *testing.T) {
	a := referenceTileETag(10, 640, 430, []string{"b", "a"}, []byte{1, 2, 3})
	b := referenceTileETag(10, 640, 430, []string{"a", "b"}, []byte{1, 2, 3})
	c := referenceTileETag(10, 640, 430, []string{"a", "b"}, []byte{1, 2, 4})
	if a != b {
		t.Fatalf("expected dataset-order-independent ETag, got %s vs %s", a, b)
	}
	if a == c {
		t.Fatalf("expected payload change to change ETag")
	}
}

func TestReferenceETagMatchesCommaListAndWeakPrefix(t *testing.T) {
	etag := `"abc123"`
	if !referenceETagMatches(`"other", W/"abc123"`, etag) {
		t.Fatalf("expected weak ETag inside comma-separated header to match")
	}
	if !referenceETagMatches(`*`, etag) {
		t.Fatalf("expected wildcard If-None-Match to match")
	}
	if referenceETagMatches(`"other", "nope"`, etag) {
		t.Fatalf("expected non-matching If-None-Match header to return false")
	}
}
