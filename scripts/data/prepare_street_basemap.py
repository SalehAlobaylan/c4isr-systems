"""Build a bounded PMTiles basemap from exact retained environment vectors using GDAL."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
import zipfile

LAYERS = ('roads', 'buildings', 'water')
RECIPE = 'street-pmtiles-v1'
RECIPE_V2 = 'street-pmtiles-v2'
MIN_ZOOM, MAX_ZOOM = 12, 16
MAX_TILE_BYTES = 32 << 20
DEFAULT_HEIGHT_M = 10.0

_NUM_RE = re.compile(r'[-+]?\d+(?:\.\d+)?')
_CLASS_MAP = {
    'commercial': 'commercial', 'retail': 'commercial', 'office': 'commercial', 'hotel': 'commercial',
    'industrial': 'industrial', 'warehouse': 'industrial', 'factory': 'industrial', 'manufacture': 'industrial',
    'residential': 'residential', 'apartments': 'residential', 'house': 'residential', 'detached': 'residential',
    'terrace': 'residential', 'dormitory': 'residential',
    'hospital': 'public', 'school': 'public', 'university': 'public', 'college': 'public',
    'civic': 'public', 'public': 'public', 'government': 'public', 'mosque': 'public',
}


def _parse_float_tag(raw) -> float | None:
    if raw is None:
        return None
    text = str(raw).strip().lower()
    m = _NUM_RE.search(text)
    if not m:
        return None
    val = float(m.group(0))
    if 'ft' in text or 'feet' in text or text.endswith("'"):
        val *= 0.3048
    return val


def derive_building_attributes(tags: dict, geom=None, ghs_index=None, default_height: float = DEFAULT_HEIGHT_M) -> dict:
    """Derive height_m, height_source, min_height, and building_class from OSM tags + optional GHS-OBAT."""
    height_m = None
    height_source = 'derived'
    raw_h = _parse_float_tag(tags.get('height'))
    if raw_h is not None and 1.5 <= raw_h <= 800.0:
        height_m = round(raw_h, 2)
        height_source = 'source-tag'
    else:
        levels = _parse_float_tag(tags.get('building:levels'))
        if levels is not None and 1.0 <= levels <= 180.0:
            height_m = round(levels * 3.3, 2)
            height_source = 'levels'
        elif geom is not None and ghs_index is not None:
            tree, centroids, heights = ghs_index
            hits = tree.query(geom)
            matched = [heights[i] for i in hits if geom.intersects(centroids[i])]
            if matched:
                height_m = round(max(matched), 2)
                height_source = 'ghs-obat'
            else:
                nearest_idx = tree.nearest(geom.centroid)
                if nearest_idx is not None and geom.centroid.distance(centroids[nearest_idx]) <= 0.00028:
                    height_m = round(heights[nearest_idx], 2)
                    height_source = 'ghs-obat'

    if height_m is None:
        height_m = float(default_height)

    raw_min = _parse_float_tag(tags.get('min_height'))
    if raw_min is not None and 0.0 <= raw_min < height_m:
        min_height = round(raw_min, 2)
    else:
        min_levels = _parse_float_tag(tags.get('building:min_level'))
        min_height = round(min_levels * 3.3, 2) if (min_levels is not None and 0.0 <= min_levels * 3.3 < height_m) else 0.0

    raw_cls = str(tags.get('building') or tags.get('amenity') or '').strip().lower()
    building_class = _CLASS_MAP.get(raw_cls, 'other')
    return {
        'height_m': float(height_m),
        'height_source': height_source,
        'min_height': float(min_height),
        'building_class': building_class,
    }


def _load_ghs_index(ghs_obat_path: Path | None):
    if ghs_obat_path is None or not ghs_obat_path.is_file():
        return None
    from shapely import STRtree
    from shapely.geometry import Point

    doc = json.loads(ghs_obat_path.read_text(encoding='utf-8'))
    centroids, heights = [], []
    for feat in doc.get('features', []):
        coords = feat.get('geometry', {}).get('coordinates')
        h = feat.get('properties', {}).get('height')
        if isinstance(coords, list) and len(coords) >= 2 and isinstance(h, (int, float)) and 2.0 <= float(h) <= 800.0:
            centroids.append(Point(float(coords[0]), float(coords[1])))
            heights.append(float(h))
    if not centroids:
        return None
    return STRtree(centroids), centroids, heights


def enrich_gpkg_buildings(gpkg_path: Path, ghs_obat_path: Path | None = None) -> int:
    """Populate height_m, height_source, min_height, and building_class on GPKG features."""
    from shapely import wkb

    ghs_index = _load_ghs_index(ghs_obat_path)
    con = sqlite3.connect(str(gpkg_path))
    try:
        cols = {row[1] for row in con.execute('PRAGMA table_info(features)').fetchall()}
        for col, ddl in (
            ('height_m', 'REAL'),
            ('height_source', 'TEXT'),
            ('min_height', 'REAL'),
            ('building_class', 'TEXT'),
        ):
            if col not in cols:
                con.execute(f'ALTER TABLE features ADD COLUMN {col} {ddl}')

        has_geom = 'geom' in cols
        select_cols = 'rowid, source_tags' + (', geom' if has_geom else '')
        rows = con.execute(f'SELECT {select_cols} FROM features').fetchall()
        updates = []
        for row in rows:
            rowid = row[0]
            tags = json.loads(row[1]) if row[1] else {}
            geom = None
            if has_geom and row[2] and ghs_index is not None:
                blob = bytes(row[2])
                if blob.startswith(b'GP'):
                    flags = blob[3]
                    env_ind = (flags >> 1) & 0x07
                    env_bytes = (0, 32, 48, 48, 64)[env_ind] if env_ind < 5 else 0
                    blob = blob[8 + env_bytes :]
                try:
                    geom = wkb.loads(blob)
                except Exception:
                    geom = None
            attrs = derive_building_attributes(tags, geom=geom, ghs_index=ghs_index)
            updates.append((attrs['height_m'], attrs['height_source'], attrs['min_height'], attrs['building_class'], rowid))
        con.executemany(
            'UPDATE features SET height_m=?, height_source=?, min_height=?, building_class=? WHERE rowid=?',
            updates,
        )
        con.commit()
        return len(updates)
    finally:
        con.close()


def generate(package, expected, output, request, *, recipe=RECIPE, ghs_obat=None, min_zoom=None, max_zoom=None):
    if recipe not in (RECIPE, RECIPE_V2):
        raise ValueError(f'Unsupported street basemap recipe: {recipe}')
    if output.exists() or request.exists():
        raise FileExistsError('PMTiles output or publication request already exists')
    eff_min = MIN_ZOOM if min_zoom is None else int(min_zoom)
    eff_max = MAX_ZOOM if max_zoom is None else int(max_zoom)
    if recipe == RECIPE:
        if (eff_min, eff_max) != (MIN_ZOOM, MAX_ZOOM):
            raise ValueError('street-pmtiles-v1 fixes zoom bounds at 12..16')
    elif not (8 <= eff_min <= 12 and 14 <= eff_max <= 16 and eff_min <= eff_max):
        raise ValueError('street-pmtiles-v2 requires 8<=minZoom<=12 and 14<=maxZoom<=16')

    with TemporaryDirectory(prefix='emad-street-basemap-') as scratch, zipfile.ZipFile(package) as archive:
        root = Path(scratch)
        data = archive.read('manifest.json')
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError('The prepared manifest differs from the pinned release')
        manifest = json.loads(data)
        members = [m for m in manifest['members'] if m['layer'] in LAYERS]
        if sorted(m['layer'] for m in members) != sorted(LAYERS):
            raise ValueError('The street profile needs one exact prepared member per vector layer')
        parent = {i['id']: i for i in manifest['inputs']}
        vector_package = root / 'source.gpkg'
        dependencies = []
        for member in members:
            name, layer = member['name'], member['layer']
            rep = parent[member['inputId']]['representation']
            if rep['producer'] != 'OpenStreetMap contributors' or not name.endswith('.gpkg'):
                raise ValueError('The street profile needs attributed OpenStreetMap vectors')
            info = archive.getinfo(name)
            if info.file_size != member['bytes'] or info.file_size > 128 << 20 or Path(name).name != name:
                raise ValueError('Prepared vector member size or name differs from the manifest')
            vector = archive.read(info)
            if hashlib.sha256(vector).hexdigest() != member['sha256']:
                raise ValueError('Prepared vector member SHA-256 differs from the manifest')
            path = root / name
            path.write_bytes(vector)
            dependencies.append({'name': name, 'sha256': member['sha256']})
            if recipe == RECIPE_V2 and layer == 'buildings':
                enrich_gpkg_buildings(path, ghs_obat)
                sql = (
                    "SELECT geom, source_id, json_extract(source_tags, '$.name') AS name, "
                    "height_m, height_source, min_height, building_class FROM features ORDER BY source_id"
                )
            elif recipe == RECIPE_V2 and layer == 'roads':
                sql = (
                    "SELECT geom, source_id, json_extract(source_tags, '$.name') AS name, "
                    "json_extract(source_tags, '$.highway') AS highway, "
                    "json_extract(source_tags, '$.oneway') AS oneway, "
                    "json_extract(source_tags, '$.lanes') AS lanes FROM features ORDER BY source_id"
                )
            else:
                sql = (
                    "SELECT geom, source_id, json_extract(source_tags, '$.name') AS name, "
                    "json_extract(source_tags, '$.highway') AS highway FROM features ORDER BY source_id"
                )
            subprocess.run(
                ['ogr2ogr', *(['-update'] if vector_package.exists() else []), '-f', 'GPKG',
                 str(vector_package), str(path), '-dialect', 'SQLITE', '-sql', sql, '-nln', layer],
                check=True,
            )
        archive_name = (
            'Riyadh reference streets'
            if recipe == RECIPE
            else str(manifest.get('name') or manifest.get('profileId') or 'EMAD reference streets')
        )
        options = [
            f'NAME={archive_name}',
            'DESCRIPTION=Bounded retained OpenStreetMap data (ODbL 1.0)',
            'TYPE=baselayer',
            f'MINZOOM={eff_min}',
            f'MAXZOOM={eff_max}',
            'MAX_SIZE=1000000',
        ]
        target = root / 'street.pmtiles'
        env = dict(os.environ, GDAL_NUM_THREADS='1')
        subprocess.run(
            ['ogr2ogr', '-f', 'PMTiles', *(arg for value in options for arg in ('-dsco', value)),
             str(target), str(vector_package)],
            check=True,
            env=env,
        )
        tile_size = target.stat().st_size
        if not 127 < tile_size <= MAX_TILE_BYTES:
            raise ValueError('Street archive exceeds the portable display budget')
        tiles = target.read_bytes()
    digest = hashlib.sha256(tiles).hexdigest()
    version = subprocess.check_output(['ogr2ogr', '--version'], text=True).strip()
    toolchain = hashlib.sha256(Path(__file__).read_bytes() + b'\0' + version.encode()).hexdigest()
    receipt = {
        'requestKey': f'{recipe}:{digest}',
        'manifestSha256': expected,
        'recipe': recipe,
        'inputs': dependencies,
        'toolchainSha256': toolchain,
        'sha256': digest,
        'bytes': len(tiles),
    }
    with output.open('xb') as stream:
        stream.write(tiles)
    with request.open('x', encoding='utf-8') as stream:
        json.dump(receipt, stream, indent=2)
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('request', type=Path)
    parser.add_argument('--manifest-sha256', required=True)
    parser.add_argument('--recipe', choices=(RECIPE, RECIPE_V2), default=RECIPE)
    parser.add_argument('--ghs-obat', type=Path, default=None)
    parser.add_argument('--min-zoom', type=int, default=None)
    parser.add_argument('--max-zoom', type=int, default=None)
    args = parser.parse_args()
    try:
        print(
            json.dumps(
                generate(
                    args.package,
                    args.manifest_sha256,
                    args.output,
                    args.request,
                    recipe=args.recipe,
                    ghs_obat=args.ghs_obat,
                    min_zoom=args.min_zoom,
                    max_zoom=args.max_zoom,
                )
            )
        )
    except (KeyError, OSError, ValueError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        parser.exit(2, f'{error}\n')
