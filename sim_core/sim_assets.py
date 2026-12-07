"""SHA-256-verified static GLB asset catalog serving for EMAD 3D simulation workbenches.

Serves visual-only, validator-certified GLB models from ``models/sim_assets/`` over
loopback HTTP with zero external network access. Visual models never alter physics,
sensor viewsheds, or evaluation scoring.
"""
from __future__ import annotations

import hashlib
from http import HTTPStatus
import json
from pathlib import Path
import re
from typing import Any

from .http_base import REPO_ROOT, json_response

ASSET_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
ASSET_GLB_ROUTE_RE = re.compile(r"^/api/assets/([a-zA-Z0-9_-]{1,64})\.glb$")


class SimAssetCatalogStore:
    """Read-only, digest-verified loader for ``models/sim_assets/manifest.json``."""

    def __init__(self, repo_root: Path = REPO_ROOT, catalog_rel: str = "models/sim_assets") -> None:
        self.repo_root = Path(repo_root).resolve()
        self.catalog_dir = (self.repo_root / catalog_rel).resolve()
        self.manifest_path = self.catalog_dir / "manifest.json"
        self._cached_mtime: float | None = None
        self._cached_manifest: dict[str, Any] | None = None
        self._verified_bytes: dict[str, tuple[str, bytes]] = {}

    def get_catalog(self) -> dict[str, Any]:
        if not self.manifest_path.is_file():
            return {
                "schema": "emad.sim-asset-catalog.v1",
                "generatedAt": "",
                "recipeVersion": "",
                "assets": {},
            }
        mtime = self.manifest_path.stat().st_mtime
        if self._cached_manifest is not None and self._cached_mtime == mtime:
            return self._cached_manifest
        doc = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        if not isinstance(doc, dict) or not isinstance(doc.get("assets"), dict):
            raise ValueError("Invalid simulation asset catalog manifest")
        self._cached_mtime = mtime
        self._cached_manifest = doc
        self._verified_bytes.clear()
        return doc

    def get_asset_glb(self, asset_id: str) -> bytes | None:
        if not ASSET_ID_RE.match(asset_id):
            return None
        catalog = self.get_catalog()
        entry = catalog.get("assets", {}).get(asset_id)
        if not isinstance(entry, dict):
            return None
        expected_sha = str(entry.get("sha256") or "").lower()
        rel_file = str(entry.get("file") or "")
        if not rel_file or not expected_sha:
            return None

        cached = self._verified_bytes.get(asset_id)
        if cached is not None and cached[0] == expected_sha:
            return cached[1]

        target = (self.catalog_dir / rel_file).resolve()
        try:
            target.relative_to(self.catalog_dir)
        except ValueError:
            return None
        if not target.is_file():
            return None

        raw = target.read_bytes()
        actual_sha = hashlib.sha256(raw).hexdigest().lower()
        if actual_sha != expected_sha:
            raise ValueError(f"Asset digest mismatch for {asset_id}: expected {expected_sha}, got {actual_sha}")

        self._verified_bytes[asset_id] = (expected_sha, raw)
        return raw


def serve_sim_assets_route(
    store: SimAssetCatalogStore,
    req_path: str,
    method: str = "GET",
) -> tuple[int, str, bytes] | None:
    """Resolve ``/api/assets/catalog`` and ``/api/assets/<role>.glb`` routes."""
    if method != "GET":
        return None
    if req_path == "/api/assets/catalog":
        try:
            return json_response(store.get_catalog())
        except Exception as exc:
            return json_response({"error": f"asset catalog unavailable: {exc}"}, HTTPStatus.INTERNAL_SERVER_ERROR)

    if req_path.startswith("/api/assets/"):
        match = ASSET_GLB_ROUTE_RE.match(req_path)
        if not match:
            return int(HTTPStatus.BAD_REQUEST), "text/plain; charset=utf-8", b"Invalid asset identifier"
        asset_id = match.group(1)
        try:
            raw = store.get_asset_glb(asset_id)
        except ValueError as exc:
            return json_response({"error": str(exc)}, HTTPStatus.CONFLICT)
        if raw is None:
            return int(HTTPStatus.NOT_FOUND), "text/plain; charset=utf-8", b"Asset not found"
        return int(HTTPStatus.OK), "model/gltf-binary", raw

    return None
