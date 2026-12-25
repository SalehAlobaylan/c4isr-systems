package investigations

import (
	"testing"
	"time"
)

func TestBuildC2PAProvenanceDeterministic(t *testing.T) {
	o := Output{
		ID:            "output_test123",
		CaseID:        "case_riyadh_flood",
		RevisionID:    "rev_1",
		ContentDigest: "abcdef0123456789",
		Manifest: OutputManifest{
			Purpose:      "distribution",
			Dependencies: []OutputDependency{{SourceID: "sentinel2"}, {SourceID: "opera-dswx"}},
			Omissions:    []string{"Layer-3 ephemeral Google context excluded."},
		},
	}
	at := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	p1 := buildC2PAProvenance(o, "deadbeef", "detached_manifest_v1", at)
	p2 := buildC2PAProvenance(o, "deadbeef", "detached_manifest_v1", at)
	if p1.ManifestSHA256 != p2.ManifestSHA256 || len(p1.ManifestSHA256) != 64 {
		t.Fatalf("expected deterministic 64-char C2PA manifest SHA-256, got %q vs %q", p1.ManifestSHA256, p2.ManifestSHA256)
	}
	if p1.Mode != "detached_manifest_v1" || p1.ClaimGenerator != "EMAD-C4ISR/1.0" {
		t.Fatalf("unexpected provenance metadata: %+v", p1)
	}
}
