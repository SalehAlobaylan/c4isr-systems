#!/usr/bin/env python3
"""EMAD Layer-1 Open Places Normalizer (Overture Maps Places & Foursquare OS Places).

Produces deterministic, rights-preserved EMAD `GeographyInput` batch artifacts
compatible with `internal/reference/geography.go` (<=5,000 features and <=8 MiB
per edition, WGS84 Point geometry, UTF-8 name <=200 bytes, no embedded CRS).
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import re
import sys
import unicodedata
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

MAX_FEATURES_PER_BATCH = 5000
MAX_BATCH_BYTES = 8 * 1024 * 1024
MAX_NAME_UTF8_BYTES = 200
KEY_PATTERN = re.compile(r"^[a-zA-Z0-9_.:-]{1,160}$")

# Priority Riyadh reference AOI from scripts/data/region_profiles/riyadh-reference-v1.json
RIYADH_REFERENCE_BOUNDS = {
    "west": 46.732,
    "south": 24.684,
    "east": 46.792,
    "north": 24.744,
}

# Al Malqa district ~1.5 km benchmark circle (Riyadh)
AL_MALQA_BENCHMARK = {
    "center_lon": 46.6075,
    "center_lat": 24.8050,
    "radius_m": 1500.0,
}

# Arabic normalization table matching db/migrations/00061_geographic_place_search.sql
_ARABIC_TRANSLATION = str.maketrans(
    {
        "\u0623": "\u0627",  # أ -> ا
        "\u0625": "\u0627",  # إ -> ا
        "\u0622": "\u0627",  # آ -> ا
        "\u0671": "\u0627",  # ٱ -> ا
        "\u0640": "",  # tatweel
        "\u064b": "",
        "\u064c": "",
        "\u064d": "",
        "\u064e": "",
        "\u064f": "",
        "\u0650": "",
        "\u0651": "",
        "\u0652": "",
        "\u0670": "",
    }
)

_LICENSE_METADATA: dict[str, dict[str, str]] = {
    "CDLA-Permissive-2.0": {
        "termsUrl": "https://cdla.dev/permissive-2-0/",
        "legalBasis": "CDLA-Permissive-2.0 open geographic dataset",
    },
    "Apache-2.0": {
        "termsUrl": "https://www.apache.org/licenses/LICENSE-2.0",
        "legalBasis": "Apache-2.0 open geographic dataset",
    },
    "CC0-1.0": {
        "termsUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
        "legalBasis": "CC0-1.0 public domain dedication",
    },
}

_CATEGORY_FAMILIES: list[tuple[str, tuple[str, ...]]] = [
    ("medical", ("hospital", "clinic", "pharmacy", "medical", "health", "emergency", "doctor", "dentist", "مستشفى", "عيادة", "صيدلية")),
    ("fuel_energy", ("gas_station", "fuel", "petrol", "ev_charging", "power", "substation", "energy", "محطة وقود", "بنزين")),
    ("water_utilities", ("water", "utility", "telecom", "sewage", "desalination", "مياه", "اتصالات")),
    ("logistics_transport", ("airport", "port", "station", "transit", "bus", "metro", "train", "warehouse", "logistics", "parking", "مطار", "محطة", "مستودع")),
    ("commercial_food", ("cafe", "coffee", "restaurant", "bakery", "supermarket", "grocery", "mall", "hotel", "bank", "atm", "shop", "store", "retail", "مقهى", "مطعم", "سوبرماركت", "فندق", "بنك")),
    ("civic_education", ("school", "university", "college", "government", "ministry", "municipality", "embassy", "police", "fire_station", "courthouse", "post_office", "مدرسة", "جامعة", "بلدية", "شرطة")),
    ("worship_community", ("mosque", "masjid", "church", "park", "stadium", "museum", "library", "community", "مسجد", "جامع", "حديقة")),
]


@dataclass(frozen=True)
class Bounds:
    west: float
    south: float
    east: float
    north: float

    def contains(self, lon: float, lat: float) -> bool:
        return self.west <= lon <= self.east and self.south <= lat <= self.north


@dataclass
class NormalizedPlace:
    key: str
    source: str
    upstream_id: str
    name: str
    arabic_name: str
    english_name: str
    aliases: list[str]
    lon: float
    lat: float
    raw_category: str
    family: str
    upstream_license: str
    upstream_dataset: str
    confidence: float | None = None
    country: str = ""
    address: str = ""
    raw_properties: dict[str, Any] = field(default_factory=dict)

    def to_emad_feature(self) -> dict[str, Any]:
        props: dict[str, Any] = {
            "key": self.key,
            "kind": "place",
            "name": self.name,
            "family": self.family,
            "rawCategory": self.raw_category,
            "upstreamSource": self.source,
            "upstreamDataset": self.upstream_dataset,
            "upstreamId": self.upstream_id,
            "upstreamLicense": self.upstream_license,
            "arabicSearchKey": fold_arabic(self.arabic_name or self.name),
        }
        if self.aliases:
            props["aliases"] = " | ".join(self.aliases)
        if self.arabic_name:
            props["nameAr"] = self.arabic_name
        if self.english_name:
            props["nameEn"] = self.english_name
        if self.country:
            props["country"] = self.country
        if self.address:
            props["address"] = self.address
        if self.confidence is not None:
            props["confidence"] = round(self.confidence, 4)
        return {
            "type": "Feature",
            "id": self.key,
            "geometry": {
                "type": "Point",
                "coordinates": [round(self.lon, 7), round(self.lat, 7)],
            },
            "properties": props,
        }


def fold_arabic(value: str) -> str:
    """Fold Arabic diacritics, tatweel and alef variants (mirrors SQL emad_geographic_search_ar_v1)."""
    if not value:
        return ""
    nfc = unicodedata.normalize("NFC", value.strip())
    folded = nfc.translate(_ARABIC_TRANSLATION).lower()
    return re.sub(r"\s+", " ", folded).strip()


def has_arabic(value: str) -> bool:
    return any("\u0600" <= ch <= "\u06ff" or "\u0750" <= ch <= "\u077f" for ch in value)


def haversine_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    r = 6371000.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def map_category_family(raw_category: str) -> str:
    lowered = fold_arabic(raw_category or "")
    for family, keywords in _CATEGORY_FAMILIES:
        for kw in keywords:
            if kw in lowered:
                return family
    return "other"


def sanitize_key(prefix: str, upstream_id: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_.:-]", "_", upstream_id.strip())
    candidate = f"{prefix}:{cleaned}" if cleaned else ""
    if not candidate or len(candidate) > 160 or not KEY_PATTERN.match(candidate):
        digest = hashlib.sha256(f"{prefix}:{upstream_id}".encode("utf-8")).hexdigest()[:32]
        candidate = f"{prefix}:{digest}"
    return candidate


def _infer_overture_license(rec: dict[str, Any]) -> tuple[str, str]:
    explicit = str(rec.get("license") or rec.get("upstream_license") or "").strip()
    sources = rec.get("sources") or []
    dataset = "overture"
    if isinstance(sources, list) and sources:
        first = sources[0]
        if isinstance(first, dict):
            dataset = str(first.get("dataset") or dataset).strip()
            if not explicit:
                explicit = str(first.get("license") or "").strip()
    if explicit in _LICENSE_METADATA:
        return explicit, dataset
    ds_low = dataset.lower()
    if "foursquare" in ds_low:
        return "Apache-2.0", dataset
    if "alltheplaces" in ds_low:
        return "CC0-1.0", dataset
    return "CDLA-Permissive-2.0", dataset


def _extract_names_overture(rec: dict[str, Any]) -> tuple[str, str, str, list[str]]:
    names = rec.get("names")
    primary = ""
    ar = ""
    en = ""
    aliases: list[str] = []
    if isinstance(names, dict):
        primary = str(names.get("primary") or "").strip()
        common = names.get("common")
        if isinstance(common, dict):
            ar = str(common.get("ar") or "").strip()
            en = str(common.get("en") or "").strip()
            for v in common.values():
                s = str(v or "").strip()
                if s and s not in aliases:
                    aliases.append(s)
        elif isinstance(common, list):
            for item in common:
                if isinstance(item, dict):
                    val = str(item.get("value") or "").strip()
                    lang = str(item.get("language") or "").lower()
                    if lang.startswith("ar") and not ar:
                        ar = val
                    elif lang.startswith("en") and not en:
                        en = val
                    if val and val not in aliases:
                        aliases.append(val)
    else:
        primary = str(rec.get("name") or "").strip()
        ar = str(rec.get("name_ar") or "").strip()
        en = str(rec.get("name_en") or "").strip()

    if not ar and has_arabic(primary):
        ar = primary
    if not en and primary and not has_arabic(primary):
        en = primary
    canonical = primary or ar or en
    aliases = [a for a in aliases if a and a != canonical]
    return canonical, ar, en, aliases


def _valid_lon_lat(lon: Any, lat: Any) -> tuple[float, float] | None:
    try:
        fl_lon = float(lon)
        fl_lat = float(lat)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(fl_lon) and math.isfinite(fl_lat)):
        return None
    if not (-180.0 <= fl_lon <= 180.0 and -90.0 <= fl_lat <= 90.0):
        return None
    return fl_lon, fl_lat


def _iter_records(path: Path, bounds: Bounds | None = None) -> Iterable[dict[str, Any]]:
    suffix = path.suffix.lower()
    if suffix == ".parquet":
        try:
            import duckdb  # type: ignore
        except ImportError as exc:
            raise RuntimeError("duckdb is required to read Parquet files; install duckdb or pass JSONL/GeoJSON/CSV") from exc
        con = duckdb.connect()
        cols = [r[0] for r in con.execute("DESCRIBE SELECT * FROM read_parquet(?)", [str(path)]).fetchall()]
        query = "SELECT * FROM read_parquet(?)"
        params: list[Any] = [str(path)]
        if bounds is not None:
            if "bbox" in cols:
                query += " WHERE bbox.xmin <= ? AND bbox.xmax >= ? AND bbox.ymin <= ? AND bbox.ymax >= ?"
                params.extend([bounds.east, bounds.west, bounds.north, bounds.south])
            elif "longitude" in cols and "latitude" in cols:
                query += " WHERE longitude BETWEEN ? AND ? AND latitude BETWEEN ? AND ?"
                params.extend([bounds.west, bounds.east, bounds.south, bounds.north])
        rel = con.execute(query, params)
        out_cols = [d[0] for d in rel.description]
        for row in rel.fetchall():
            yield dict(zip(out_cols, row))
        con.close()
        return
    if suffix == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as f:
            for row in csv.DictReader(f):
                yield dict(row)
        return
    text = path.read_text(encoding="utf-8")
    if suffix in (".jsonl", ".ndjson"):
        for line in text.splitlines():
            line = line.strip()
            if line:
                yield json.loads(line)
        return
    parsed = json.loads(text)
    if isinstance(parsed, dict) and parsed.get("type") == "FeatureCollection":
        for feat in parsed.get("features") or []:
            yield feat
    elif isinstance(parsed, list):
        for item in parsed:
            yield item
    else:
        raise ValueError(f"Unsupported input JSON structure in {path}")


def normalize_records(
    records: Iterable[dict[str, Any]],
    source: str,
    bounds: Bounds | None = None,
) -> tuple[list[NormalizedPlace], list[dict[str, Any]]]:
    """Normalize Overture or Foursquare OS records into EMAD places + review exclusions."""
    if source not in ("overture", "foursquare_os"):
        raise ValueError(f"Unsupported source: {source}")

    places: list[NormalizedPlace] = []
    exclusions: list[dict[str, Any]] = []

    for idx, raw in enumerate(records):
        rec = dict(raw)
        geom = rec.get("geometry")
        props = rec.get("properties") if isinstance(rec.get("properties"), dict) else rec

        lon: Any = None
        lat: Any = None
        if isinstance(geom, dict) and geom.get("type") == "Point":
            coords = geom.get("coordinates") or []
            if len(coords) >= 2:
                lon, lat = coords[0], coords[1]
        if lon is None or lat is None:
            lon = props.get("longitude", props.get("lon", rec.get("longitude", rec.get("lon"))))
            lat = props.get("latitude", props.get("lat", rec.get("latitude", rec.get("lat"))))

        valid = _valid_lon_lat(lon, lat)
        upstream_id = str(
            rec.get("id")
            or props.get("fsq_place_id")
            or props.get("id")
            or f"row-{idx}"
        ).strip()

        if valid is None:
            exclusions.append({"index": idx, "upstreamId": upstream_id, "reason": "invalid_coordinates"})
            continue
        fl_lon, fl_lat = valid
        if bounds is not None and not bounds.contains(fl_lon, fl_lat):
            exclusions.append({"index": idx, "upstreamId": upstream_id, "reason": "outside_bounds"})
            continue

        if source == "overture":
            canonical, ar, en, aliases = _extract_names_overture(props)
            cats = props.get("categories")
            raw_cat = ""
            if isinstance(cats, dict):
                raw_cat = str(cats.get("primary") or "").strip()
            else:
                raw_cat = str(props.get("category") or "").strip()
            lic, ds = _infer_overture_license(props)
            conf_raw = props.get("confidence")
            conf = float(conf_raw) if conf_raw is not None and str(conf_raw) != "" else None
            country = str(props.get("country") or "").strip()
            address = ""
            addrs = props.get("addresses")
            if isinstance(addrs, list) and addrs and isinstance(addrs[0], dict):
                address = str(addrs[0].get("freeform") or "").strip()
                if not country:
                    country = str(addrs[0].get("country") or "").strip()
            prefix = "ovt"
        else:
            canonical = str(props.get("name") or "").strip()
            ar = str(props.get("name_ar") or "").strip()
            en = str(props.get("name_en") or "").strip()
            if not ar and has_arabic(canonical):
                ar = canonical
            if not en and canonical and not has_arabic(canonical):
                en = canonical
            aliases = [a for a in (ar, en) if a and a != canonical]
            raw_cat = str(props.get("fsq_category_labels") or props.get("category") or "").strip()
            lic = "Apache-2.0"
            ds = "foursquare_os_places"
            conf = None
            country = str(props.get("country") or "").strip()
            address = str(props.get("address") or "").strip()
            prefix = "fsq"

        if not canonical:
            exclusions.append({"index": idx, "upstreamId": upstream_id, "reason": "missing_name"})
            continue
        if len(canonical.encode("utf-8")) > MAX_NAME_UTF8_BYTES:
            exclusions.append(
                {
                    "index": idx,
                    "upstreamId": upstream_id,
                    "reason": "name_exceeds_200_utf8_bytes",
                    "byteLength": len(canonical.encode("utf-8")),
                }
            )
            continue

        key = sanitize_key(prefix, upstream_id)
        places.append(
            NormalizedPlace(
                key=key,
                source=source,
                upstream_id=upstream_id,
                name=canonical,
                arabic_name=ar,
                english_name=en,
                aliases=aliases,
                lon=fl_lon,
                lat=fl_lat,
                raw_category=raw_cat or "unclassified",
                family=map_category_family(raw_cat or canonical),
                upstream_license=lic,
                upstream_dataset=ds,
                confidence=conf,
                country=country,
                address=address,
            )
        )

    places.sort(key=lambda p: (p.source, p.key))
    return places, exclusions


def build_emad_batches(
    places: list[NormalizedPlace],
    source_id: str,
    version: str,
    label_prefix: str,
    max_features: int = MAX_FEATURES_PER_BATCH,
    max_bytes: int = MAX_BATCH_BYTES,
) -> list[dict[str, Any]]:
    """Chunk normalized places deterministically into EMAD GeographyInput batches."""
    if not places:
        return []
    batches: list[dict[str, Any]] = []
    current_features: list[dict[str, Any]] = []
    current_licenses: set[str] = set()

    def flush(batch_idx: int) -> None:
        fc = {"type": "FeatureCollection", "features": list(current_features)}
        artifact_bytes = json.dumps(fc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        digest = hashlib.sha256(artifact_bytes).hexdigest()
        licenses_sorted = sorted(current_licenses)
        primary_lic = licenses_sorted[0] if licenses_sorted else "CDLA-Permissive-2.0"
        lic_meta = _LICENSE_METADATA.get(primary_lic, _LICENSE_METADATA["CDLA-Permissive-2.0"])
        attribution = f"{label_prefix} ({', '.join(licenses_sorted)})"
        batches.append(
            {
                "batchIndex": batch_idx,
                "sourceId": source_id,
                "label": f"{label_prefix} batch {batch_idx:03d}"[:200],
                "version": f"{version}-b{batch_idx:03d}",
                "featureCount": len(current_features),
                "byteLength": len(artifact_bytes),
                "sha256": digest,
                "licenses": licenses_sorted,
                "rights": {
                    "id": f"rights:{source_id}:{version}",
                    "retainRaw": True,
                    "allowAnalysis": True,
                    "attribution": attribution,
                    "termsUrl": lic_meta["termsUrl"],
                    "legalBasis": lic_meta["legalBasis"],
                    "outputPermissions": {"geographicContextExport": True},
                },
                "receipt": {
                    "schema": "emad.open-places-normalized.v1",
                    "sourceId": source_id,
                    "version": version,
                    "batchIndex": batch_idx,
                    "licenses": licenses_sorted,
                    "featureCount": len(current_features),
                    "artifactSha256": digest,
                },
                "artifact": fc,
            }
        )

    # O(N) incremental UTF-8 byte accounting for {"type":"FeatureCollection","features":[...]}
    base_wrapper_bytes = len(b'{"type":"FeatureCollection","features":[]}')
    current_bytes = base_wrapper_bytes

    for p in places:
        feat = p.to_emad_feature()
        feat_bytes = len(json.dumps(feat, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        sep_bytes = 1 if current_features else 0
        if current_features and (len(current_features) + 1 > max_features or current_bytes + sep_bytes + feat_bytes > max_bytes):
            flush(len(batches) + 1)
            current_features = []
            current_licenses = set()
            current_bytes = base_wrapper_bytes
            sep_bytes = 0
        current_features.append(feat)
        current_licenses.add(p.upstream_license)
        current_bytes += sep_bytes + feat_bytes

    if current_features:
        flush(len(batches) + 1)
    return batches


def find_cross_source_matches(
    places_a: list[NormalizedPlace],
    places_b: list[NormalizedPlace],
    max_distance_m: float = 35.0,
) -> list[dict[str, Any]]:
    """Identify likely duplicate entities across two open datasets without mutating either source."""
    matches: list[dict[str, Any]] = []
    for a in places_a:
        fa = fold_arabic(a.name)
        fa_en = fold_arabic(a.english_name)
        for b in places_b:
            dist = haversine_m(a.lon, a.lat, b.lon, b.lat)
            if dist > max_distance_m:
                continue
            fb = fold_arabic(b.name)
            fb_en = fold_arabic(b.english_name)
            name_match = bool(
                (fa and fb and (fa == fb or fa in fb or fb in fa))
                or (fa_en and fb_en and (fa_en == fb_en or fa_en in fb_en or fb_en in fa_en))
            )
            if name_match:
                matches.append(
                    {
                        "sourceA": a.source,
                        "keyA": a.key,
                        "nameA": a.name,
                        "sourceB": b.source,
                        "keyB": b.key,
                        "nameB": b.name,
                        "distanceMeters": round(dist, 2),
                    }
                )
    return matches


def _parse_bounds(raw: str | None) -> Bounds | None:
    if not raw:
        return None
    if raw == "riyadh":
        return Bounds(**RIYADH_REFERENCE_BOUNDS)
    parts = [float(x.strip()) for x in raw.split(",")]
    if len(parts) != 4:
        raise ValueError("bounds must be 'riyadh' or 'west,south,east,north'")
    return Bounds(parts[0], parts[1], parts[2], parts[3])


def cmd_normalize(args: argparse.Namespace) -> int:
    input_path = Path(args.input)
    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    bounds = _parse_bounds(args.bounds)

    places, exclusions = normalize_records(_iter_records(input_path, bounds=bounds), args.source, bounds=bounds)
    batches = build_emad_batches(
        places=places,
        source_id=args.source_id,
        version=args.version,
        label_prefix=args.label,
    )

    manifest_batches: list[dict[str, Any]] = []
    for b in batches:
        artifact_path = out_dir / f"{args.source_id}-{args.version}-b{b['batchIndex']:03d}.geojson"
        artifact_bytes = json.dumps(b["artifact"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        artifact_path.write_bytes(artifact_bytes)
        entry = {k: v for k, v in b.items() if k != "artifact"}
        entry["artifactFile"] = artifact_path.name
        manifest_batches.append(entry)

    manifest = {
        "schema": "emad.open-places-manifest.v1",
        "source": args.source,
        "sourceId": args.source_id,
        "version": args.version,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "bounds": None if bounds is None else bounds.__dict__,
        "acceptedCount": len(places),
        "excludedCount": len(exclusions),
        "exclusions": exclusions,
        "batches": manifest_batches,
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"manifest": str(manifest_path), "accepted": len(places), "excluded": len(exclusions), "batches": len(batches)}))
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    manifest_path = Path(args.manifest)
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    base = manifest_path.parent
    for b in manifest.get("batches", []):
        artifact_path = base / b["artifactFile"]
        raw = artifact_path.read_bytes()
        digest = hashlib.sha256(raw).hexdigest()
        if digest != b["sha256"]:
            print(f"DIGEST MISMATCH for {artifact_path}: expected {b['sha256']} got {digest}", file=sys.stderr)
            return 1
        if len(raw) > MAX_BATCH_BYTES:
            print(f"BATCH TOO LARGE: {artifact_path} ({len(raw)} bytes)", file=sys.stderr)
            return 1
        fc = json.loads(raw.decode("utf-8"))
        feats = fc.get("features") or []
        if not (1 <= len(feats) <= MAX_FEATURES_PER_BATCH):
            print(f"INVALID FEATURE COUNT in {artifact_path}: {len(feats)}", file=sys.stderr)
            return 1
    print(json.dumps({"verified": True, "batches": len(manifest.get("batches", []))}))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="EMAD Layer-1 Open Places Normalizer")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_norm = sub.add_parser("normalize", help="Normalize Overture or Foursquare OS places into EMAD GeographyInput batches")
    p_norm.add_argument("--source", choices=["overture", "foursquare_os"], required=True)
    p_norm.add_argument("--input", required=True, help="Input JSON/GeoJSON/JSONL/CSV/Parquet file")
    p_norm.add_argument("--output-dir", required=True)
    p_norm.add_argument("--source-id", default="open_places")
    p_norm.add_argument("--version", default="v2026.12")
    p_norm.add_argument("--label", default="Open Places Riyadh")
    p_norm.add_argument("--bounds", default="riyadh", help="'riyadh' or 'west,south,east,north'")
    p_norm.set_defaults(func=cmd_normalize)

    p_ver = sub.add_parser("verify", help="Verify manifest digests and EMAD GeographyInput batch constraints")
    p_ver.add_argument("--manifest", required=True)
    p_ver.set_defaults(func=cmd_verify)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
