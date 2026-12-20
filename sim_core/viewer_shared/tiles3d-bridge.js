/**
 * Zero-CDN-safe OGC 3D Tiles 1.1 bridge & HUD toggle controller for EMAD Three.js viewers.
 *
 * Supports:
 * 1. Offline/local OGC 3D Tilesets (`/api/runs/<id>/tiles3d/tileset.json` or `window.__C4ISR_CONFIG__.tiles3dUrl`)
 * 2. Google Photorealistic 3D Tiles (`https://tile.googleapis.com/v1/3dtiles/root.json?key=<API_KEY>`)
 * 3. Custom Cesium Ion / OGC 3D Tiles URLs (persisted in localStorage or `?tiles3d=` / `?gmapsKey=`)
 *
 * Uses local vendored `3d-tiles-renderer` first; falls back cleanly to EMAD's
 * verified offline procedural Riyadh buildings + terrain drape whenever offline
 * or unconfigured. Strict EMAD boundary: `fidelity: "visual_only"` (`computationalUse: false`).
 */
import * as THREE from 'three';

const WGS84_A = 6378137.0;
const WGS84_E2 = 6.6943799901413165e-3;
const DEG2RAD = Math.PI / 180;
const STORAGE_KEY = 'emad_tiles3d_source_v1';

/**
 * Compute the 4x4 matrix that transforms WGS84 ECEF coordinates into EMAD's
 * Three.js local ENU Y-up frame [east, up, -north] centered at `originLonLatH`.
 */
export function buildEcefToEnuThreeMatrix(originLonLatH) {
  const lon = originLonLatH[0] * DEG2RAD;
  const lat = originLonLatH[1] * DEG2RAD;
  const h = originLonLatH[2] || 0;

  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const sinLon = Math.sin(lon);
  const cosLon = Math.cos(lon);
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);

  const ox = (n + h) * cosLat * cosLon;
  const oy = (n + h) * cosLat * sinLon;
  const oz = (n * (1 - WGS84_E2) + h) * sinLat;

  const rot = new THREE.Matrix4().set(
    -sinLon,          cosLon,          0,       0,
    cosLat * cosLon,  cosLat * sinLon, sinLat,  0,
    sinLat * cosLon,  sinLat * sinLon, -cosLat, 0,
    0,                0,               0,       1,
  );
  const trans = new THREE.Matrix4().makeTranslation(-ox, -oy, -oz);
  return rot.multiply(trans);
}

/**
 * Normalize either a raw Google Maps API key (AIza...) or a full tileset URL.
 */
export function resolveTiles3DSource(rawInput) {
  const val = String(rawInput || '').trim();
  if (!val) return null;
  if (/^https?:\/\//i.test(val) || val.startsWith('/')) {
    return { url: val, label: val.includes('tile.googleapis.com') ? 'Google 3D' : 'OGC 3D Tiles' };
  }
  // Treat bare token (e.g. AIza...) as Google Maps Photorealistic 3D Tiles API key
  return {
    url: `https://tile.googleapis.com/v1/3dtiles/root.json?key=${encodeURIComponent(val)}`,
    label: 'Google 3D',
  };
}

export function getSavedTiles3DSource(defaultUrl = null) {
  const qs = new URLSearchParams(window.location.search);
  const qKey = qs.get('gmapsKey') || qs.get('tiles3d');
  if (qKey) return resolveTiles3DSource(qKey);
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved) return resolveTiles3DSource(saved);
  } catch { /* storage restricted */ }
  if (window.__C4ISR_CONFIG__?.googleMapsApiKey) {
    return resolveTiles3DSource(window.__C4ISR_CONFIG__.googleMapsApiKey);
  }
  if (window.__C4ISR_CONFIG__?.tiles3dUrl) {
    return resolveTiles3DSource(window.__C4ISR_CONFIG__.tiles3dUrl);
  }
  return defaultUrl ? resolveTiles3DSource(defaultUrl) : null;
}

/**
 * Attempt to mount an OGC 3D Tiles 1.1 tileset (local or Photorealistic 3D Tiles).
 */
export async function mountOptional3DTiles({
  tilesetUrl,
  originLonLatH,
  camera,
  renderer,
  targetGroup,
  headers = {},
  vendorModulePath = '/vendor/3d-tiles-renderer/index.module.js',
  onLoaded,
}) {
  const noop = (reason = 'unconfigured') => ({ active: false, reason, update() {}, dispose() {} });
  if (!tilesetUrl || !Array.isArray(originLonLatH)) return noop('no_url');

  const isExternal = /^https?:\/\//i.test(tilesetUrl);
  if (!isExternal) {
    try {
      const probe = await fetch(tilesetUrl, { method: 'HEAD', headers });
      if (!probe.ok) return noop('not_found');
    } catch {
      return noop('offline');
    }
  }

  let mod;
  try {
    mod = await import(/* @vite-ignore */ vendorModulePath);
  } catch {
    return noop('renderer_not_vendored');
  }
  const TilesRenderer = mod.TilesRenderer || mod.default?.TilesRenderer;
  if (!TilesRenderer) return noop('renderer_invalid');

  // Detect Google Photorealistic 3D Tiles so we attach GoogleCloudAuthPlugin (session token handling)
  let googleApiKey = null;
  let effectiveUrl = tilesetUrl;
  try {
    const parsedUrl = new URL(tilesetUrl, window.location.origin);
    if (parsedUrl.hostname.includes('tile.googleapis.com')) {
      googleApiKey = parsedUrl.searchParams.get('key');
      if (googleApiKey && mod.GoogleCloudAuthPlugin) {
        effectiveUrl = undefined;
      }
    }
  } catch { /* keep raw URL */ }

  const tilesRenderer = effectiveUrl ? new TilesRenderer(effectiveUrl) : new TilesRenderer();
  if (googleApiKey && mod.GoogleCloudAuthPlugin) {
    tilesRenderer.registerPlugin(new mod.GoogleCloudAuthPlugin({ apiToken: googleApiKey, autoRefreshToken: true }));
  }
  if (mod.GLTFExtensionsPlugin) {
    try {
      const { DRACOLoader } = await import('three/addons/loaders/DRACOLoader.js');
      const dracoLoader = new DRACOLoader();
      dracoLoader.setDecoderPath('/vendor/three/examples/jsm/libs/draco/gltf/');
      tilesRenderer.registerPlugin(new mod.GLTFExtensionsPlugin({ dracoLoader }));
    } catch { /* proceed without draco */ }
  }
  if (mod.TilesFadePlugin) {
    try {
      tilesRenderer.registerPlugin(new mod.TilesFadePlugin());
    } catch { /* optional fade */ }
  }

  if (!isExternal && headers && Object.keys(headers).length > 0) {
    tilesRenderer.fetchOptions = { headers };
  }
  tilesRenderer.errorTarget = 8;
  tilesRenderer.setCamera(camera);
  tilesRenderer.setResolutionFromRenderer(camera, renderer);

  const rootMatrix = buildEcefToEnuThreeMatrix(originLonLatH);
  tilesRenderer.group.matrixAutoUpdate = false;
  tilesRenderer.group.matrix.copy(rootMatrix);
  tilesRenderer.group.matrixWorldNeedsUpdate = true;

  tilesRenderer.addEventListener('load-model', ({ scene }) => {
    scene.traverse((obj) => {
      if (obj.isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });
  });

  targetGroup.add(tilesRenderer.group);
  onLoaded?.(tilesRenderer);

  return {
    active: true,
    reason: 'active',
    tilesRenderer,
    update(cam, rend) {
      tilesRenderer.setCamera(cam);
      tilesRenderer.setResolutionFromRenderer(cam, rend);
      cam.updateMatrixWorld();
      tilesRenderer.update();
    },
    dispose() {
      targetGroup.remove(tilesRenderer.group);
      tilesRenderer.dispose();
    },
  };
}

/**
 * Shared HUD controller for the "Photorealistic 3D Tiles" toggle + source config
 * button across all 3 EMAD viewers. Automatically toggles procedural buildings
 * & imagery drape when Photorealistic 3D Tiles are active to prevent z-fighting,
 * and falls back cleanly to the offline procedural Riyadh scene on any failure.
 */
export function createTiles3DController({
  checkboxEl,
  configBtnEl,
  statusEl,
  camera,
  renderer,
  tilesGroup,
  getOrigin,
  getDefaultUrl,
  getHeaders,
  onActiveChange,
}) {
  let handle = null;
  let enabled = false;

  function setStatus(text, tone = '') {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  }

  function unmount() {
    if (handle) {
      handle.dispose();
      handle = null;
    }
    enabled = false;
    onActiveChange?.(false);
  }

  async function sync(wantActive) {
    if (!wantActive) {
      unmount();
      setStatus('Offline', 'muted');
      if (checkboxEl) checkboxEl.checked = false;
      return false;
    }

    const source = getSavedTiles3DSource(getDefaultUrl?.());
    if (!source) {
      unmount();
      setStatus('Set Key/URL', 'warn');
      if (checkboxEl) checkboxEl.checked = false;
      return false;
    }

    const origin = getOrigin?.();
    if (!Array.isArray(origin)) {
      setStatus('Wait Run', 'muted');
      return false;
    }

    unmount();
    setStatus('Loading…', 'info');
    handle = await mountOptional3DTiles({
      tilesetUrl: source.url,
      originLonLatH: origin,
      camera,
      renderer,
      targetGroup: tilesGroup,
      headers: getHeaders?.() || {},
    });

    if (handle.active) {
      enabled = true;
      setStatus(source.label, 'good');
      if (checkboxEl) checkboxEl.checked = true;
      onActiveChange?.(true);
      return true;
    }

    const reasonLabel =
      handle.reason === 'renderer_not_vendored'
        ? 'Need Vendor'
        : handle.reason === 'not_found'
          ? 'No Local Tiles'
          : 'Fallback';
    setStatus(reasonLabel, 'warn');
    if (checkboxEl) checkboxEl.checked = false;
    onActiveChange?.(false);
    return false;
  }

  function promptConfigure() {
    let current = '';
    try { current = window.localStorage.getItem(STORAGE_KEY) || ''; } catch { /* ignore */ }
    const entered = window.prompt(
      'Photorealistic 3D Tiles source:\nPaste a Google Maps API key (AIza...) OR an OGC 3D Tileset URL (https://.../tileset.json).\nLeave blank to clear and use offline procedural Riyadh.',
      current,
    );
    if (entered === null) return;
    const trimmed = entered.trim();
    try {
      if (trimmed) window.localStorage.setItem(STORAGE_KEY, trimmed);
      else window.localStorage.removeItem(STORAGE_KEY);
    } catch { /* ignore */ }
    if (trimmed) {
      sync(true);
    } else {
      sync(false);
    }
  }

  if (checkboxEl) {
    checkboxEl.addEventListener('change', () => {
      if (checkboxEl.checked && !getSavedTiles3DSource(getDefaultUrl?.())) {
        promptConfigure();
        return;
      }
      sync(checkboxEl.checked);
    });
  }
  if (configBtnEl) {
    configBtnEl.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      promptConfigure();
    });
  }

  // Initial status badge without forcing network access on startup
  const initialSource = getSavedTiles3DSource(null);
  setStatus(initialSource ? 'Ready' : 'Offline', 'muted');

  return {
    async refreshForRun() {
      if (enabled || checkboxEl?.checked) {
        await sync(true);
      } else {
        const saved = getSavedTiles3DSource(null);
        setStatus(saved ? 'Ready' : 'Offline', 'muted');
      }
    },
    update(cam = camera, rend = renderer) {
      if (handle?.active) handle.update(cam, rend);
    },
    isActive() {
      return Boolean(handle?.active);
    },
    dispose: unmount,
  };
}
