"""Unit tests for EMAD Layer-1 Open Places normalization and Riyadh benchmarking."""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from benchmark_riyadh_places import format_markdown, run_benchmark
from prepare_open_places import (
    RIYADH_REFERENCE_BOUNDS,
    Bounds,
    build_emad_batches,
    find_cross_source_matches,
    fold_arabic,
    main as cli_main,
    normalize_records,
)


def _sample_overture_records() -> list[dict]:
    return [
        {
            "id": "ovt-riyadh-hosp-1",
            "geometry": {"type": "Point", "coordinates": [46.7617, 24.7144]},
            "names": {
                "primary": "مستشفى الملك فهد التخصصي",
                "common": {"ar": "مُسْتَشْفَى المَلِك فَهْد التخصصي", "en": "King Fahad Specialist Hospital"},
            },
            "categories": {"primary": "hospital"},
            "sources": [{"dataset": "meta", "license": "CDLA-Permissive-2.0"}],
            "confidence": 0.96,
            "addresses": [{"freeform": "Olaya, Riyadh", "country": "SA"}],
        },
        {
            "id": "ovt-riyadh-fuel-2",
            "geometry": {"type": "Point", "coordinates": [46.7520, 24.7010]},
            "names": {"primary": "Aldrees Fuel Station", "common": {"ar": "محطة الدريس للوقود", "en": "Aldrees Fuel Station"}},
            "categories": {"primary": "gas_station"},
            "sources": [{"dataset": "Foursquare", "license": "Apache-2.0"}],
            "confidence": 0.89,
        },
        {
            "id": "ovt-malqa-cafe-3",
            "geometry": {"type": "Point", "coordinates": [46.6080, 24.8055]},
            "names": {"primary": "مقهى الملقا المختص", "common": {"en": "Al Malqa Specialty Cafe"}},
            "categories": {"primary": "coffee_shop"},
            "sources": [{"dataset": "AllThePlaces", "license": "CC0-1.0"}],
        },
        # Invalid coordinates -> excluded
        {
            "id": "ovt-bad-coord",
            "geometry": {"type": "Point", "coordinates": [240.0, 24.7]},
            "names": {"primary": "Bad Coordinate Place"},
            "categories": {"primary": "cafe"},
        },
        # Overlength UTF-8 name (>200 bytes) -> excluded for review
        {
            "id": "ovt-overlength",
            "geometry": {"type": "Point", "coordinates": [46.7600, 24.7100]},
            "names": {"primary": "م" * 120},
            "categories": {"primary": "cafe"},
        },
    ]


def _sample_foursquare_records() -> list[dict]:
    return [
        {
            "fsq_place_id": "fsq-riyadh-hosp-1",
            "longitude": 46.76175,
            "latitude": 24.71442,
            "name": "King Fahad Specialist Hospital",
            "name_ar": "مستشفى الملك فهد التخصصي",
            "fsq_category_labels": "Health and Medicine > Hospital",
            "country": "SA",
            "address": "Riyadh",
        },
        {
            "fsq_place_id": "fsq-malqa-cafe-1",
            "longitude": 46.60805,
            "latitude": 24.80552,
            "name": "Al Malqa Specialty Cafe",
            "name_ar": "مقهى الملقا المختص",
            "fsq_category_labels": "Dining and Drinking > Cafe, Coffee, and Tea House",
            "country": "SA",
        },
    ]


def test_arabic_folding_matches_sql_rules() -> None:
    assert fold_arabic("أَحْمَدُ ـ إِبْرَاهِيم") == "احمد ابراهيم"
    assert fold_arabic("مُسْتَشْفَى") == fold_arabic("مستشفى")


def test_overture_multi_license_and_exclusions() -> None:
    bounds = Bounds(**RIYADH_REFERENCE_BOUNDS)
    places, exclusions = normalize_records(_sample_overture_records(), "overture", bounds=bounds)
    assert len(places) == 2
    by_id = {p.upstream_id: p for p in places}
    assert by_id["ovt-riyadh-hosp-1"].upstream_license == "CDLA-Permissive-2.0"
    assert by_id["ovt-riyadh-hosp-1"].family == "medical"
    assert by_id["ovt-riyadh-fuel-2"].upstream_license == "Apache-2.0"
    assert by_id["ovt-riyadh-fuel-2"].family == "fuel_energy"

    reasons = {e["upstreamId"]: e["reason"] for e in exclusions}
    assert reasons["ovt-bad-coord"] == "invalid_coordinates"
    assert reasons["ovt-overlength"] == "name_exceeds_200_utf8_bytes"
    assert reasons["ovt-malqa-cafe-3"] == "outside_bounds"


def test_batch_chunking_and_deterministic_digests() -> None:
    places, _ = normalize_records(_sample_overture_records(), "overture", bounds=None)
    batches_1 = build_emad_batches(places, source_id="overture_riyadh", version="v2026.12", label_prefix="Overture Riyadh", max_features=2)
    batches_2 = build_emad_batches(places, source_id="overture_riyadh", version="v2026.12", label_prefix="Overture Riyadh", max_features=2)

    assert len(batches_1) == 2
    assert [b["sha256"] for b in batches_1] == [b["sha256"] for b in batches_2]
    for b in batches_1:
        assert b["rights"]["retainRaw"] is True
        assert b["rights"]["allowAnalysis"] is True
        assert b["rights"]["termsUrl"].startswith("https://")
        assert b["artifact"]["type"] == "FeatureCollection"
        assert "crs" not in b["artifact"]
        for feat in b["artifact"]["features"]:
            assert feat["geometry"]["type"] == "Point"
            assert feat["properties"]["kind"] == "place"
            assert len(feat["properties"]["name"].encode("utf-8")) <= 200


def test_cross_source_dedup_and_benchmark() -> None:
    ovt, _ = normalize_records(_sample_overture_records(), "overture", bounds=None)
    fsq, _ = normalize_records(_sample_foursquare_records(), "foursquare_os", bounds=None)

    matches = find_cross_source_matches(ovt, fsq, max_distance_m=35.0)
    assert len(matches) == 2

    report = run_benchmark(ovt, fsq)
    assert report["riyadhReferenceAoi"]["sources"]["overture"]["totalPlaces"] == 2
    assert report["riyadhReferenceAoi"]["sources"]["foursquare_os"]["totalPlaces"] == 1
    assert report["riyadhReferenceAoi"]["overtureFoursquareOverlapCount"] == 1
    assert report["alMalqaCircle"]["overtureFoursquareOverlapCount"] == 1
    md = format_markdown(report)
    assert "Riyadh Reference AOI" in md
    assert "Al Malqa (1.5 km)" in md


def test_cli_normalize_and_verify(tmp_path: Path) -> None:
    in_file = tmp_path / "overture.json"
    in_file.write_text(json.dumps(_sample_overture_records(), ensure_ascii=False), encoding="utf-8")
    out_dir = tmp_path / "out"

    rc = cli_main(
        [
            "normalize",
            "--source",
            "overture",
            "--input",
            str(in_file),
            "--output-dir",
            str(out_dir),
            "--source-id",
            "overture_riyadh",
            "--version",
            "v2026.12",
            "--bounds",
            "riyadh",
        ]
    )
    assert rc == 0
    manifest_path = out_dir / "manifest.json"
    assert manifest_path.exists()
    assert cli_main(["verify", "--manifest", str(manifest_path)]) == 0


def test_linear_scale_chunking_5200_features() -> None:
    import time

    records = [
        {
            "id": f"ovt-scale-{i:05d}",
            "geometry": {"type": "Point", "coordinates": [46.74 + (i % 50) * 0.001, 24.69 + (i // 50) * 0.0004]},
            "names": {"primary": f"Riyadh Facility {i}"},
            "categories": {"primary": "hospital" if i % 10 == 0 else "cafe"},
            "sources": [{"dataset": "meta", "license": "CDLA-Permissive-2.0"}],
        }
        for i in range(5200)
    ]
    start = time.perf_counter()
    places, exclusions = normalize_records(records, "overture", bounds=None)
    batches = build_emad_batches(places, source_id="overture_scale", version="v2026.12", label_prefix="Overture Scale")
    elapsed = time.perf_counter() - start

    assert len(exclusions) == 0
    assert len(batches) == 2
    assert batches[0]["featureCount"] == 5000
    assert batches[1]["featureCount"] == 200
    assert all(b["byteLength"] <= 8 * 1024 * 1024 for b in batches)
    assert elapsed < 3.0, f"O(N) batching took too long: {elapsed:.2f}s"
