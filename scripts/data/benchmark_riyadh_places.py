#!/usr/bin/env python3
"""Benchmark Layer-1 open POI coverage (OSM vs Overture Maps vs Foursquare OS) for Riyadh."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path
from typing import Any

try:
    from prepare_open_places import (
        AL_MALQA_BENCHMARK,
        RIYADH_REFERENCE_BOUNDS,
        Bounds,
        NormalizedPlace,
        _iter_records,
        find_cross_source_matches,
        has_arabic,
        haversine_m,
        normalize_records,
    )
except ImportError:
    from .prepare_open_places import (  # type: ignore
        AL_MALQA_BENCHMARK,
        RIYADH_REFERENCE_BOUNDS,
        Bounds,
        NormalizedPlace,
        _iter_records,
        find_cross_source_matches,
        has_arabic,
        haversine_m,
        normalize_records,
    )


def _summarize_source(name: str, places: list[NormalizedPlace]) -> dict[str, Any]:
    total = len(places)
    ar_count = sum(1 for p in places if p.arabic_name or has_arabic(p.name))
    en_count = sum(1 for p in places if p.english_name or (p.name and not has_arabic(p.name)))
    families = dict(sorted(Counter(p.family for p in places).items()))
    licenses = dict(sorted(Counter(p.upstream_license for p in places).items()))
    return {
        "source": name,
        "totalPlaces": total,
        "arabicNamedCount": ar_count,
        "arabicCoveragePct": round((ar_count / total) * 100.0, 2) if total else 0.0,
        "englishNamedCount": en_count,
        "families": families,
        "licenses": licenses,
    }


def _filter_circle(places: list[NormalizedPlace], center_lon: float, center_lat: float, radius_m: float) -> list[NormalizedPlace]:
    return [p for p in places if haversine_m(p.lon, p.lat, center_lon, center_lat) <= radius_m]


def run_benchmark(
    overture_places: list[NormalizedPlace],
    foursquare_places: list[NormalizedPlace],
    osm_places: list[NormalizedPlace] | None = None,
) -> dict[str, Any]:
    """Compare Riyadh priority AOI and Al Malqa 1.5km coverage across open POI sources."""
    osm_list = osm_places or []
    riyadh_bounds = Bounds(**RIYADH_REFERENCE_BOUNDS)

    ovt_riyadh = [p for p in overture_places if riyadh_bounds.contains(p.lon, p.lat)]
    fsq_riyadh = [p for p in foursquare_places if riyadh_bounds.contains(p.lon, p.lat)]
    osm_riyadh = [p for p in osm_list if riyadh_bounds.contains(p.lon, p.lat)]

    ovt_malqa = _filter_circle(
        overture_places,
        AL_MALQA_BENCHMARK["center_lon"],
        AL_MALQA_BENCHMARK["center_lat"],
        AL_MALQA_BENCHMARK["radius_m"],
    )
    fsq_malqa = _filter_circle(
        foursquare_places,
        AL_MALQA_BENCHMARK["center_lon"],
        AL_MALQA_BENCHMARK["center_lat"],
        AL_MALQA_BENCHMARK["radius_m"],
    )
    osm_malqa = _filter_circle(
        osm_list,
        AL_MALQA_BENCHMARK["center_lon"],
        AL_MALQA_BENCHMARK["center_lat"],
        AL_MALQA_BENCHMARK["radius_m"],
    )

    overlap_riyadh = find_cross_source_matches(ovt_riyadh, fsq_riyadh, max_distance_m=35.0)
    overlap_malqa = find_cross_source_matches(ovt_malqa, fsq_malqa, max_distance_m=35.0)

    return {
        "schema": "emad.riyadh-open-places-benchmark.v1",
        "riyadhReferenceAoi": {
            "bounds": RIYADH_REFERENCE_BOUNDS,
            "sources": {
                "overture": _summarize_source("overture", ovt_riyadh),
                "foursquare_os": _summarize_source("foursquare_os", fsq_riyadh),
                "osm": _summarize_source("osm", osm_riyadh),
            },
            "overtureFoursquareOverlapCount": len(overlap_riyadh),
            "estimatedUniqueCombined": len(ovt_riyadh) + len(fsq_riyadh) - len(overlap_riyadh),
        },
        "alMalqaCircle": {
            "spec": AL_MALQA_BENCHMARK,
            "sources": {
                "overture": _summarize_source("overture", ovt_malqa),
                "foursquare_os": _summarize_source("foursquare_os", fsq_malqa),
                "osm": _summarize_source("osm", osm_malqa),
            },
            "overtureFoursquareOverlapCount": len(overlap_malqa),
            "estimatedUniqueCombined": len(ovt_malqa) + len(fsq_malqa) - len(overlap_malqa),
        },
    }


def format_markdown(report: dict[str, Any]) -> str:
    lines = [
        "# Riyadh Open Places Coverage Benchmark",
        "",
        "| Area | Source | Total POIs | Arabic Named | Arabic % | Top Families |",
        "| :--- | :--- | ---: | ---: | ---: | :--- |",
    ]
    for area_key, area_label in (("riyadhReferenceAoi", "Riyadh Reference AOI"), ("alMalqaCircle", "Al Malqa (1.5 km)")):
        area = report[area_key]
        for src_name, summary in area["sources"].items():
            fams = ", ".join(f"{k}:{v}" for k, v in summary["families"].items()) or "none"
            lines.append(
                f"| {area_label} | `{src_name}` | {summary['totalPlaces']} | {summary['arabicNamedCount']} | {summary['arabicCoveragePct']}% | {fams} |"
            )
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Benchmark Riyadh open POI coverage")
    parser.add_argument("--overture", required=True, help="Overture Places input file")
    parser.add_argument("--foursquare", required=True, help="Foursquare OS Places input file")
    parser.add_argument("--output-json", required=True)
    parser.add_argument("--output-md", default="")
    args = parser.parse_args(argv)

    ovt, _ = normalize_records(_iter_records(Path(args.overture)), "overture", bounds=None)
    fsq, _ = normalize_records(_iter_records(Path(args.foursquare)), "foursquare_os", bounds=None)
    report = run_benchmark(ovt, fsq)
    Path(args.output_json).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    if args.output_md:
        Path(args.output_md).write_text(format_markdown(report), encoding="utf-8")
    print(json.dumps({"outputJson": args.output_json, "riyadhCombined": report["riyadhReferenceAoi"]["estimatedUniqueCombined"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
