"""Deterministic pure-Python PMTiles v3 writer and RGB PNG encoder."""
from __future__ import annotations

import gzip
import hashlib
import json
from pathlib import Path
import re
import struct
import zlib

HEADER_BYTES = 127
COMPRESSION_NONE = 1
COMPRESSION_GZIP = 2
TILE_UNKNOWN = 0
TILE_MVT = 1
TILE_PNG = 2


def _rotate(n: int, x: int, y: int, rx: int, ry: int) -> tuple[int, int]:
    if ry == 0:
        if rx != 0:
            return n - 1 - y, n - 1 - x
        return y, x
    return x, y


def zxy_to_tile_id(z: int, x: int, y: int) -> int:
    """Convert Web Mercator (z, x, y) to PMTiles v3 Hilbert tile ID."""
    if not (0 <= z <= 26):
        raise ValueError(f"Zoom level {z} out of supported range 0..26")
    limit = 1 << z
    if not (0 <= x < limit and 0 <= y < limit):
        raise ValueError(f"Tile coordinates ({z}, {x}, {y}) outside zoom bounds")
    acc = ((1 << (2 * z)) - 1) // 3
    tx, ty = x, y
    a = z - 1
    while a >= 0:
        s = 1 << a
        rx = 1 if (tx & s) else 0
        ry = 1 if (ty & s) else 0
        acc += ((3 * rx) ^ ry) << (2 * a)
        tx, ty = _rotate(s, tx & (s - 1), ty & (s - 1), rx, ry)
        a -= 1
    return acc


def encode_uvarint(value: int) -> bytes:
    """Encode a non-negative integer as an unsigned LEB128 varint."""
    if value < 0:
        raise ValueError("Varint must be non-negative")
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


_SAFE_MEMBER_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")


def extract_verified_member(archive, entries: dict, member: dict, scratch_dir: Path, lib) -> Path:
    """Safely extract and stream-verify digest/size of a named package member into scratch_dir."""
    name = str(member["name"])
    if not _SAFE_MEMBER_RE.fullmatch(name) or name in (".", "..") or ".." in name or Path(name).name != name:
        raise ValueError(f"Unsafe archive member name: {name}")
    target = scratch_dir / name
    info = entries[name]
    max_bytes = int(member["bytes"])
    if info.file_size != max_bytes or max_bytes < 0:
        raise ValueError(f"Package member size changed: {name}")
    digest = hashlib.sha256()
    written = 0
    try:
        with archive.open(info) as src, target.open("xb") as dst:
            while chunk := src.read(256 << 10):
                written += len(chunk)
                if written > max_bytes:
                    raise ValueError(f"Package member exceeded declared byte budget: {name}")
                digest.update(chunk)
                dst.write(chunk)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    if (digest.hexdigest(), written) != (member["sha256"], max_bytes):
        target.unlink(missing_ok=True)
        raise ValueError(f"Package member digest changed: {name}")
    return target


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    body = chunk_type + data
    crc = zlib.crc32(body) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + body + struct.pack(">I", crc)


def _encode_png(buf: bytes, width: int, height: int, *, channels: int, color_type: int) -> bytes:
    if width < 1 or height < 1 or len(buf) != width * height * channels:
        raise ValueError(f"PNG buffer length must equal width * height * {channels}")
    stride = width * channels
    raw = bytearray((stride + 1) * height)
    for row in range(height):
        dst_off = row * (stride + 1)
        raw[dst_off] = 0
        src_off = row * stride
        raw[dst_off + 1 : dst_off + 1 + stride] = buf[src_off : src_off + stride]
    ihdr = struct.pack(">IIBBBBB", width, height, 8, color_type, 0, 0, 0)
    idat = zlib.compress(bytes(raw), level=6)
    return b"\x89PNG\r\n\x1a\n" + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", idat) + _png_chunk(b"IEND", b"")


def encode_rgb_png(rgb: bytes, width: int, height: int) -> bytes:
    """Encode an 8-bit RGB byte buffer (width * height * 3) as a deterministic PNG."""
    return _encode_png(rgb, width, height, channels=3, color_type=2)


def encode_rgba_png(rgba: bytes, width: int, height: int) -> bytes:
    """Encode an 8-bit NRGBA byte buffer (width * height * 4) as a deterministic PNG."""
    return _encode_png(rgba, width, height, channels=4, color_type=6)


def _encode_directory(entries: list[tuple[int, int, int, int]]) -> bytes:
    """Serialize PMTiles v3 directory entries: (tile_id, offset, length, run_length)."""
    out = bytearray()
    out.extend(encode_uvarint(len(entries)))
    last_id = 0
    for tile_id, _, _, _ in entries:
        out.extend(encode_uvarint(tile_id - last_id))
        last_id = tile_id
    for _, _, _, run_len in entries:
        out.extend(encode_uvarint(run_len))
    for _, _, length, _ in entries:
        out.extend(encode_uvarint(length))
    prev_end = 0
    for i, (_, offset, length, _) in enumerate(entries):
        if i > 0 and offset == prev_end:
            out.extend(encode_uvarint(0))
        else:
            out.extend(encode_uvarint(offset + 1))
        prev_end = offset + length
    return bytes(out)


def _gzip_deterministic(data: bytes) -> bytes:
    return gzip.compress(data, compresslevel=6, mtime=0)


def build_pmtiles_v3(
    tiles: list[tuple[int, int, int, bytes]],
    metadata: dict,
    *,
    tile_type: int,
    tile_compression: int,
    bounds: tuple[float, float, float, float],
    min_zoom: int,
    max_zoom: int,
    center_zoom: int | None = None,
) -> bytes:
    """Assemble a spec-compliant PMTiles v3 archive with clustered root directory."""
    if not tiles:
        raise ValueError("PMTiles archive requires at least one tile")
    min_lon, min_lat, max_lon, max_lat = bounds
    if min_lon >= max_lon or min_lat >= max_lat:
        raise ValueError("Invalid archive geographic bounds")

    id_tiles: list[tuple[int, bytes]] = []
    seen_ids: set[int] = set()
    for z, x, y, payload in tiles:
        if not payload:
            continue
        if not (min_zoom <= z <= max_zoom):
            raise ValueError(f"Tile zoom {z} outside archive zoom bounds [{min_zoom}, {max_zoom}]")
        tid = zxy_to_tile_id(z, x, y)
        if tid in seen_ids:
            raise ValueError(f"Duplicate tile ({z}, {x}, {y})")
        seen_ids.add(tid)
        id_tiles.append((tid, payload))
    if not id_tiles:
        raise ValueError("PMTiles archive requires non-empty tile payloads")
    id_tiles.sort(key=lambda item: item[0])

    # Deduplicate identical tile payloads while merging contiguous run-length entries.
    content_map: dict[bytes, tuple[int, int]] = {}
    tile_blob = bytearray()
    entries: list[tuple[int, int, int, int]] = []
    for tid, payload in id_tiles:
        digest = hashlib.sha256(payload).digest()
        stored = content_map.get(digest)
        if stored is None:
            offset = len(tile_blob)
            length = len(payload)
            tile_blob.extend(payload)
            content_map[digest] = (offset, length)
        else:
            offset, length = stored
        if entries:
            prev_tid, prev_off, prev_len, prev_run = entries[-1]
            if prev_off == offset and prev_len == length and prev_tid + prev_run == tid:
                entries[-1] = (prev_tid, prev_off, prev_len, prev_run + 1)
                continue
        entries.append((tid, offset, length, 1))

    root_bytes = _gzip_deterministic(_encode_directory(entries))
    meta_bytes = _gzip_deterministic(json.dumps(metadata, separators=(",", ":"), sort_keys=True).encode("utf-8"))

    root_offset = HEADER_BYTES
    meta_offset = root_offset + len(root_bytes)
    if meta_offset > 16384:
        raise ValueError(f"PMTiles v3 root directory exceeds 16 KiB initial-fetch budget ({meta_offset} bytes)")
    leaf_offset = meta_offset + len(meta_bytes)
    tile_offset = leaf_offset
    tile_len = len(tile_blob)

    cz = center_zoom if center_zoom is not None else min(max_zoom, max(min_zoom, (min_zoom + max_zoom) // 2))
    clon = (min_lon + max_lon) * 0.5
    clat = (min_lat + max_lat) * 0.5

    header = bytearray(HEADER_BYTES)
    header[0:7] = b"PMTiles"
    header[7] = 3
    struct.pack_into(
        "<11Q",
        header,
        8,
        root_offset,
        len(root_bytes),
        meta_offset,
        len(meta_bytes),
        leaf_offset,
        0,
        tile_offset,
        tile_len,
        len(id_tiles),
        len(entries),
        len(content_map),
    )
    header[96] = 1  # clustered
    header[97] = COMPRESSION_GZIP
    header[98] = tile_compression
    header[99] = tile_type
    header[100] = min_zoom & 0xFF
    header[101] = max_zoom & 0xFF
    struct.pack_into(
        "<iiiiBii",
        header,
        102,
        int(round(min_lon * 1e7)),
        int(round(min_lat * 1e7)),
        int(round(max_lon * 1e7)),
        int(round(max_lat * 1e7)),
        cz & 0xFF,
        int(round(clon * 1e7)),
        int(round(clat * 1e7)),
    )

    return bytes(header) + root_bytes + meta_bytes + bytes(tile_blob)
