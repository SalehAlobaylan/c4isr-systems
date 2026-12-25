package artifacts

import "testing"

func TestParseByteRange(t *testing.T) {
	cases := []struct {
		header string
		size   int64
		want   *ByteRange
		ok     bool
	}{
		{"", 1000, nil, true},
		{"bytes=0-99", 1000, &ByteRange{0, 99}, true},
		{"bytes=900-5000", 1000, &ByteRange{900, 999}, true},
		{"bytes=500-", 1000, &ByteRange{500, 999}, true},
		{"bytes=-100", 1000, &ByteRange{900, 999}, true},
		{"bytes=0-1,2-3", 1000, nil, false},
		{"bytes=1000-1001", 1000, nil, false},
		{"items=0-10", 1000, nil, false},
	}
	for _, tc := range cases {
		got, err := ParseByteRange(tc.header, tc.size)
		if tc.ok && err != nil {
			t.Fatalf("header %q unexpected err: %v", tc.header, err)
		}
		if !tc.ok && err == nil {
			t.Fatalf("header %q expected error", tc.header)
		}
		if tc.want == nil && got != nil {
			t.Fatalf("header %q got %+v want nil", tc.header, got)
		}
		if tc.want != nil && (got == nil || *got != *tc.want) {
			t.Fatalf("header %q got %+v want %+v", tc.header, got, tc.want)
		}
	}
}

func TestRasterArtifactKindsAndQuotas(t *testing.T) {
	for _, kind := range []string{"imagery_cog", "imagery_pmtiles", "source_raster", "imagery_window"} {
		if !isRasterArtifactKind(kind) {
			t.Fatalf("expected %s to be a raster artifact kind", kind)
		}
		if sourceQuotaBytes(kind) < 8<<30 {
			t.Fatalf("expected >= 8 GiB default raster quota for %s", kind)
		}
	}
	if isRasterArtifactKind("imagery_subset") {
		t.Fatal("imagery_subset should remain non-raster")
	}
	if sourceQuotaBytes("imagery_subset") != 512*1024*1024 {
		t.Fatal("legacy non-raster quota changed unexpectedly")
	}
}
