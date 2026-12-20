import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { SimAssetRegistry } from '../shared/sim-asset-loader.js';
import { mountBuildingsLayer } from '../shared/building-renderer.js';
import {
  attachFreeFlyControls,
  buildCoastalWater,
  createCameraAnimator,
  createSimRendererScene,
  createTacticalComposer,
  disposeGroup,
  drapeImageryOnTerrain,
  enuToThree,
  loadTerrainObject,
  threeToLonLat,
} from '../shared/scene-core.js';
import {
  createAltitudeDropLines,
  createCanvasRecorder,
  createConformedRoadMesh,
  createGroundDustSystem,
  createImpactMarker,
  createInterceptBurst,
  createRadarCoverageOverlay,
  createRadarObsReticle,
  createSafeWindowGate,
  createScorchDecalSystem,
  createSmokePlumeSystem,
  createTacticalCalloutManager,
  createTacticalCylinderVolume,
  createTacticalRibbon,
  createTacticalSitePad,
  createTrafficFlowLayer,
  createUrbanPropsLayer,
  createWindStreamlines,
} from '../shared/tactical-fx.js';
import { createTiles3DController } from '../shared/tiles3d-bridge.js';

const API_BASE = (() => {
  const p = window.location.pathname;
  if (p.startsWith('/sim-viewers/sim')) return '/api/v1/sim-platform/sim';
  if (p.startsWith('/viewer/sim')) return '/api/sim';
  return '/api';
})();
const USES_GO_GATEWAY = API_BASE.startsWith('/api/v1/');
function apiHeaders(extra = {}) {
  const h = { ...extra };
  const tok = window.__C4ISR_CONFIG__?.apiToken;
  if (USES_GO_GATEWAY && tok) h.Authorization = `Bearer ${tok}`;
  return h;
}
function apiFetch(relPath, opts = {}) {
  return fetch(`${API_BASE}${relPath}`, { ...opts, headers: apiHeaders(opts.headers || {}) });
}
async function loadGlbAuth(url) {
  const loader = new GLTFLoader();
  loader.setRequestHeader(apiHeaders());
  return loader.loadAsync(url);
}

const simAssets = new SimAssetRegistry({ apiBase: API_BASE, getHeaders: apiHeaders });

// ── Procedural 3D Tactical Models (oriented along +Z forward, then lookAt'd!) ──
function createThreatModel(kind) {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0xff5c72, emissive: 0x6b0b1a, roughness: 0.35, metalness: 0.35 });
  const wingMat = new THREE.MeshStandardMaterial({ color: 0xff8a99, emissive: 0x450610, roughness: 0.45, metalness: 0.25 });
  const glowMat = new THREE.MeshBasicMaterial({ color: 0xffea94 });

  if (kind === 'ballistic_missile') {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(8, 11, 78, 12), bodyMat);
    body.rotation.x = Math.PI / 2;
    g.add(body);
    const nose = new THREE.Mesh(new THREE.ConeGeometry(8, 28, 12), wingMat);
    nose.rotation.x = Math.PI / 2;
    nose.position.z = 52;
    g.add(nose);
    for (let i = 0; i < 4; i++) {
      const fin = new THREE.Mesh(new THREE.BoxGeometry(26, 2.5, 16), wingMat);
      fin.position.z = -30;
      fin.rotation.z = (i * Math.PI) / 4;
      g.add(fin);
    }
    const flame = new THREE.Mesh(new THREE.ConeGeometry(9, 34, 10), glowMat);
    flame.rotation.x = -Math.PI / 2;
    flame.position.z = -54;
    g.add(flame);
  } else if (kind === 'cruise_missile') {
    const body = new THREE.Mesh(new THREE.CylinderGeometry(6, 7, 68, 10), bodyMat);
    body.rotation.x = Math.PI / 2;
    g.add(body);
    const nose = new THREE.Mesh(new THREE.ConeGeometry(6, 18, 10), wingMat);
    nose.rotation.x = Math.PI / 2;
    nose.position.z = 42;
    g.add(nose);
    const wings = new THREE.Mesh(new THREE.BoxGeometry(58, 2.5, 14), wingMat);
    wings.position.z = 2;
    g.add(wings);
    const tail = new THREE.Mesh(new THREE.BoxGeometry(24, 2, 10), wingMat);
    tail.position.z = -28;
    g.add(tail);
    const vfin = new THREE.Mesh(new THREE.BoxGeometry(2, 16, 10), wingMat);
    vfin.position.set(0, 8, -28);
    g.add(vfin);
    const exhaust = new THREE.Mesh(new THREE.SphereGeometry(7, 8, 8), glowMat);
    exhaust.position.z = -37;
    g.add(exhaust);
  } else {
    // Delta-wing One-Way UAV
    const fus = new THREE.Mesh(new THREE.ConeGeometry(8, 56, 8), bodyMat);
    fus.rotation.x = Math.PI / 2;
    g.add(fus);
    const shape = new THREE.Shape();
    shape.moveTo(0, 26);
    shape.lineTo(36, -20);
    shape.lineTo(0, -14);
    shape.lineTo(-36, -20);
    shape.closePath();
    const wingGeom = new THREE.ExtrudeGeometry(shape, { depth: 3, bevelEnabled: false });
    wingGeom.rotateX(Math.PI / 2);
    const wing = new THREE.Mesh(wingGeom, wingMat);
    wing.position.y = 1.5;
    g.add(wing);
    for (const sx of [-35, 35]) {
      const tip = new THREE.Mesh(new THREE.BoxGeometry(2.5, 14, 14), bodyMat);
      tip.position.set(sx, 5, -16);
      g.add(tip);
    }
    const tailGlow = new THREE.Mesh(new THREE.SphereGeometry(6, 8, 8), glowMat);
    tailGlow.position.z = -24;
    g.add(tailGlow);
  }
  return g;
}

function createInterceptorModel() {
  const g = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: 0xe6fff3, emissive: 0x16804d, roughness: 0.25, metalness: 0.4 });
  const finMat = new THREE.MeshStandardMaterial({ color: 0x69f0ae, emissive: 0x1d9e60 });
  const plumeMat = new THREE.MeshBasicMaterial({ color: 0xa8ffdd });
  const body = new THREE.Mesh(new THREE.CylinderGeometry(5, 6, 56, 10), bodyMat);
  body.rotation.x = Math.PI / 2;
  g.add(body);
  const nose = new THREE.Mesh(new THREE.ConeGeometry(5, 18, 10), finMat);
  nose.rotation.x = Math.PI / 2;
  nose.position.z = 36;
  g.add(nose);
  for (let i = 0; i < 2; i++) {
    const fin = new THREE.Mesh(new THREE.BoxGeometry(22, 2, 14), finMat);
    fin.position.z = -20;
    fin.rotation.z = (i * Math.PI) / 2;
    g.add(fin);
  }
  const plume = new THREE.Mesh(new THREE.ConeGeometry(7, 36, 8), plumeMat);
  plume.rotation.x = -Math.PI / 2;
  plume.position.z = -46;
  g.add(plume);
  return g;
}

function createRadarStation(pos) {
  const root = new THREE.Group();
  root.position.copy(pos);
  const mast = new THREE.Mesh(
    new THREE.CylinderGeometry(10, 18, 52, 8),
    new THREE.MeshStandardMaterial({ color: 0x26485c, roughness: 0.6, metalness: 0.4 })
  );
  mast.position.y = 26;
  root.add(mast);

  const rotor = new THREE.Group();
  rotor.position.y = 56;
  const dish = new THREE.Mesh(
    new THREE.BoxGeometry(46, 16, 6),
    new THREE.MeshStandardMaterial({ color: 0x58d5ff, emissive: 0x105570, roughness: 0.3 })
  );
  const feed = new THREE.Mesh(
    new THREE.ConeGeometry(6, 18, 8),
    new THREE.MeshBasicMaterial({ color: 0xb8f0ff })
  );
  feed.rotation.x = -Math.PI / 2;
  feed.position.z = 12;
  rotor.add(dish, feed);
  root.add(rotor);
  return { root, rotor };
}

function createLauncherStation(pos, targetPos) {
  const root = new THREE.Group();
  root.position.copy(pos);
  const base = new THREE.Mesh(
    new THREE.BoxGeometry(48, 18, 34),
    new THREE.MeshStandardMaterial({ color: 0x244738, roughness: 0.7 })
  );
  base.position.y = 9;
  root.add(base);

  const turret = new THREE.Group();
  turret.position.y = 22;
  const dir = new THREE.Vector3().subVectors(targetPos, pos);
  turret.rotation.y = Math.atan2(dir.x, dir.z);
  const tubeMat = new THREE.MeshStandardMaterial({ color: 0x69f0ae, emissive: 0x114d31, roughness: 0.35 });
  for (const ox of [-10, 10]) {
    for (const oy of [0, 10]) {
      const tube = new THREE.Mesh(new THREE.CylinderGeometry(4.2, 4.2, 44, 8), tubeMat);
      tube.position.set(ox, oy + 10, 4);
      tube.rotation.x = Math.PI * 0.32;
      turret.add(tube);
    }
  }
  root.add(turret);
  return root;
}

// ── Trajectory interpolation returning both position & forward velocity direction ──
function interpTrajectory(samples, t) {
  if (!samples || samples.length === 0) return null;
  if (t < samples[0].tS) return null;
  if (t >= samples[samples.length - 1].tS) {
    const last = samples[samples.length - 1];
    const prev = samples[Math.max(0, samples.length - 2)];
    const pos = enuToThree(last.enu);
    const vel = enuToThree(last.enu).sub(enuToThree(prev.enu));
    return { pos, vel, ended: true, tS: last.tS };
  }
  let lo = 0, hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].tS <= t) lo = mid; else hi = mid;
  }
  const a = samples[lo], b = samples[hi];
  const f = (t - a.tS) / Math.max(b.tS - a.tS, 1e-6);
  const pa = enuToThree(a.enu), pb = enuToThree(b.enu);
  const vel = pb.clone().sub(pa);
  return { pos: pa.clone().lerp(pb, f), vel, ended: false, tS: t };
}

function interpTrailPoint(points, tRel) {
  if (!points || points.length === 0 || tRel < 0) return null;
  if (tRel >= points[points.length - 1][0]) {
    const last = points[points.length - 1];
    return { pos: enuToThree([last[1], last[2], last[3]]), impacted: true, reachedIndex: points.length - 1 };
  }
  let lo = 0, hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] <= tRel) lo = mid; else hi = mid;
  }
  const a = points[lo], b = points[hi];
  const f = (tRel - a[0]) / Math.max(b[0] - a[0], 1e-6);
  return {
    pos: enuToThree([
      a[1] + f * (b[1] - a[1]),
      a[2] + f * (b[2] - a[2]),
      a[3] + f * (b[3] - a[3]),
    ]),
    impacted: false,
    reachedIndex: lo,
  };
}

function buildEllipseLine(fp, colorHex, dashed = false) {
  const ellPts = [];
  const ang = (fp.ellipseAngleDeg * Math.PI) / 180;
  const ca = Math.cos(ang), sa = Math.sin(ang);
  const cE = fp.centroidEnu[0], cN = fp.centroidEnu[1], cU = fp.centroidEnu[2] + 11;
  for (let i = 0; i <= 72; i++) {
    const th = (i / 72) * Math.PI * 2;
    const lx = fp.ellipse90SemiMajorM * Math.cos(th);
    const ly = fp.ellipse90SemiMinorM * Math.sin(th);
    const e = cE + lx * ca - ly * sa;
    const n = cN + lx * sa + ly * ca;
    ellPts.push(enuToThree([e, n, cU]));
  }
  const geom = new THREE.BufferGeometry().setFromPoints(ellPts);
  const mat = dashed
    ? new THREE.LineDashedMaterial({ color: colorHex, dashSize: 38, gapSize: 22, transparent: true, opacity: 0.85 })
    : new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.95 });
  const line = new THREE.Line(geom, mat);
  if (dashed) line.computeLineDistances();
  return line;
}

function setLoading(title, stage, detail) {
  const overlay = document.getElementById('loading-overlay');
  overlay.classList.remove('hidden');
  if (title) document.getElementById('loading-title').textContent = title;
  if (stage) document.getElementById('loading-stage').textContent = stage;
  if (detail) document.getElementById('loading-detail').textContent = detail;
}

function hideLoading() {
  document.getElementById('loading-overlay').classList.add('hidden');
}

async function resolveDataEndpoints(overrideRunId = null) {
  const params = new URLSearchParams(window.location.search);
  const requestedRun = overrideRunId || params.get('run');
  const mapOrigin = params.get('mapOrigin');
  if (mapOrigin) {
    try {
      const u = new URL(mapOrigin);
      if (['127.0.0.1', 'localhost'].includes(u.hostname)) {
        document.getElementById('map-return-link').href = `${u.origin}/map`;
      }
    } catch { /* ignore */ }
  } else if (window.location.pathname.startsWith('/sim-viewers/')) {
    document.getElementById('map-return-link').href = '/map';
  }

  const meta = API_BASE === '/api' ? await (await fetch('/data/meta.json')).json() : { serviceMode: true };
  if (!meta.serviceMode) {
    return {
      serviceMode: false,
      jobId: null,
      hasGlb: meta.hasGlb,
      hasImagery: meta.hasImagery,
      replayUrl: '/data/replay.json',
      glbUrl: '/data/terrain.glb',
      imageryUrl: '/data/imagery.json',
      buildingsUrl: null,
      allRuns: [],
    };
  }

  const runsPayload = await (await apiFetch('/runs')).json();
  const allRuns = runsPayload.runs || [];
  let jobId = requestedRun;

  if (!jobId) {
    const completed = allRuns.find((r) => r.status === 'completed') || allRuns[0];
    if (!completed) {
      setLoading(
        'No Simulation Runs Yet',
        'Waiting for a run from the EMAD Map…',
        'Open the EMAD Map (http://127.0.0.1:5173/map), click Simulate in the left rail, configure radar/threat/wind, and click Run Simulation.'
      );
      return null;
    }
    jobId = completed.jobId;
    const url = new URL(window.location.href);
    url.searchParams.set('run', jobId);
    window.history.replaceState({}, '', url.toString());
  }

  let job = null;
  let notFoundRetries = 0;
  while (true) {
    const res = await apiFetch(`/runs/${encodeURIComponent(jobId)}`);
    if (res.status === 404 && notFoundRetries < 25) {
      notFoundRetries += 1;
      setLoading(
        'Starting EMAD 3D Simulation…',
        'Receiving scenario from EMAD Map…',
        `Waiting for run ${jobId} to initialize on local simulation engine.`
      );
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    if (!res.ok) throw new Error(`Simulation run "${jobId}" was not found on this service.`);
    job = await res.json();
    if (job.status === 'completed') break;
    if (job.status === 'failed' || job.status === 'interrupted' || job.status === 'cancelled') {
      throw new Error(job.error || job.stage || 'Simulation failed.');
    }
    setLoading(
      `Running: ${job.title || jobId}`,
      job.stage || 'Running 3-DOF simulation…',
      `Environment: ${job.environmentTitle || job.environmentId} · Mode: ${job.mode} · Seed: ${job.seed}`
    );
    await new Promise((r) => setTimeout(r, 260));
  }

  const latestRuns = (await (await apiFetch('/runs')).json()).runs || allRuns;
  return {
    serviceMode: true,
    jobId,
    hasGlb: Boolean(job.hasGlb),
    hasImagery: Boolean(job.hasImagery),
    replayUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/replay.json`,
    glbUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/terrain.glb`,
    imageryUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/imagery.json`,
    buildingsUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/buildings.bin`,
    allRuns: latestRuns,
  };
}

async function init() {
  const statusEl = document.getElementById('status-line');
  let endpoints = await resolveDataEndpoints();
  if (!endpoints) return;

  setLoading('Loading 3D Scene…', 'Fetching simulation replay & terrain assets…');

  // Three.js Renderer, Scene, Camera, Controls (created once, reused across What-If hot reloads!)
  const container = document.getElementById('viewport');
  const { renderer, scene, camera, controls, fitSunShadow, setSkyPreset, getSkyPreset, setWindDirection, setQualityPreset } = createSimRendererScene(container, {
    skyPreset: 'day',
    far: 70000,
    maxPixelRatio: 1.5,
  });
  const composer = createTacticalComposer(renderer, scene, camera, { enabled: false, aoEnabled: true });
  const callouts = createTacticalCalloutManager(container);
  createCanvasRecorder(renderer.domElement, document.getElementById('btn-rec-clip'));
  let coastalWater = null;
  let urbanPropsHandle = null;
  let trafficFlowHandle = null;
  let windStreamlines = null;
  let latestOriginLonLatH = null;
  let latestTilesDefaultUrl = null;
  const smokeSystem = createSmokePlumeSystem();
  const dustSystem = createGroundDustSystem();
  const scorchSystem = createScorchDecalSystem();
  const fxGroup = new THREE.Group();
  fxGroup.add(smokeSystem.group, dustSystem.group, scorchSystem.group);

  // World root supports clean visual vertical exaggeration (zScale) pivoted at terrainMinY
  const worldRoot = new THREE.Group();
  scene.add(worldRoot);

  const layerGroups = {
    terrain: new THREE.Group(),
    tiles3d: new THREE.Group(),
    imagery: new THREE.Group(),
    buildings: new THREE.Group(),
    roads: new THREE.Group(),
    coverage: new THREE.Group(),
    wind: new THREE.Group(),
    staticSites: new THREE.Group(),
    optimizer: new THREE.Group(),
    ghostCompare: new THREE.Group(),
    guides: new THREE.Group(),
    truth: new THREE.Group(),
    obs: new THREE.Group(),
    shrapnel: new THREE.Group(),
    roadBarriers: new THREE.Group(),
    smoke: fxGroup,
  };
  Object.values(layerGroups).forEach((g) => worldRoot.add(g));

  const tiles3dController = createTiles3DController({
    checkboxEl: document.getElementById('tog-tiles3d'),
    configBtnEl: document.getElementById('btn-tiles3d-cfg'),
    statusEl: document.getElementById('tiles3d-status'),
    camera,
    renderer,
    tilesGroup: layerGroups.tiles3d,
    getOrigin: () => latestOriginLonLatH,
    getDefaultUrl: () => latestTilesDefaultUrl,
    getHeaders: () => apiHeaders(),
    onActiveChange: (active) => {
      const bChk = document.getElementById('tog-buildings');
      const iChk = document.getElementById('tog-imagery');
      layerGroups.buildings.visible = !active && (bChk ? bChk.checked : true);
      layerGroups.imagery.visible = !active && (iChk ? iChk.checked : true);
    },
  });

  // Mutable state shared across hot-reloaded runs
  let replay = null;
  let loadedEnvManifest = null;
  let buildingsHandle = null;
  let buildingColorMode = 0;
  let terrainMinY = 0;
  let surfaceWindVec = new THREE.Vector3(6, 0, -2);
  let zScale = 1.0;
  let sceneCenter = new THREE.Vector3();
  let sceneSize = 4000;
  let radarPos = new THREE.Vector3();
  let radarRotor = null;
  let radarArticulatedDish = null;
  let launcherPosRef = new THREE.Vector3();
  let launcherAssetRef = null;

  let policyNames = [];
  let activePolicy = 'safe_window';
  let currentRun = null;
  let simTime = 0;
  let maxTime = 60;
  let playing = true;
  let speed = 1.0;
  let followMode = null; // null | 'threat' | 'interceptor'

  // Smooth camera transition & WASD/QE free-fly controllers
  const camAnim = createCameraAnimator(camera, controls);
  const freeFly = attachFreeFlyControls(camera, controls, {
    minSpeed: 450,
    distFactor: 0.65,
    verticalScale: 0.7,
    onFlyStart: () => {
      followMode = null;
      camAnim.cancel();
    },
  });

  // Dynamic objects for current policy
  let threatModel, interceptorModel, burstMesh, shockRingMesh, losLine, trackHeadMesh;
  let activeThreatLine, activeIntLine;
  let threatLineCoords = [], intLineCoords = [];
  let fragMeshes = [];
  let impactMeshes = [];
  let firstRoadBarrierS = Infinity;
  let obsDotObjects = [];
  let civilianActors = [];
  let pickableObjects = [];

  function applyZScale(scaleVal) {
    zScale = scaleVal;
    worldRoot.scale.set(1, zScale, 1);
    worldRoot.position.y = terrainMinY * (1 - zScale);
    document.getElementById('zscale-val').textContent = `${zScale.toFixed(2)}×`;
  }

  function toWorldPos(localVec) {
    return new THREE.Vector3(localVec.x, (localVec.y - terrainMinY) * zScale + terrainMinY, localVec.z);
  }

  function animateCameraTo(targetPos, camOffset, dur = 0.55) {
    followMode = null;
    const worldT = toWorldPos(targetPos);
    camAnim.flyTo(worldT.clone().add(camOffset), worldT, dur);
  }

  // Click-to-Inspect Raycaster
  const raycaster = new THREE.Raycaster();
  const pointerDown = new THREE.Vector2();
  const inspCard = document.getElementById('inspector-card');
  const inspTitle = document.getElementById('insp-title');
  const inspBody = document.getElementById('insp-body');
  document.getElementById('insp-close').onclick = () => inspCard.classList.remove('visible');

  function showInspection(info) {
    inspTitle.textContent = info.title;
    inspBody.innerHTML = info.items
      .map(([k, v]) => `<div class="insp-kv"><span>${k}</span><strong>${v}</strong></div>`)
      .join('');
    inspCard.classList.add('visible');
  }

  renderer.domElement.addEventListener('pointerdown', (e) => {
    pointerDown.set(e.clientX, e.clientY);
  });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (Math.hypot(e.clientX - pointerDown.x, e.clientY - pointerDown.y) > 6) return;
    if (!pickableObjects.length) return;
    const rect = renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1
    );
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects(pickableObjects, false);
    if (hits.length > 0 && hits[0].object.userData.inspect) {
      showInspection(hits[0].object.userData.inspect);
    }
  });

  // ── Load / Reload Terrain & Static Environment Layers (cached if same manifest!) ──
  async function loadEnvironmentGeometry(newReplay, ep) {
    const manifestSha = newReplay.environment.manifestSha256;
    if (loadedEnvManifest === manifestSha) return;
    loadedEnvManifest = manifestSha;

    coastalWater = null;
    if (buildingsHandle) {
      buildingsHandle.dispose();
      buildingsHandle = null;
    }
    disposeGroup(layerGroups.terrain);
    disposeGroup(layerGroups.imagery);
    disposeGroup(layerGroups.buildings);
    disposeGroup(layerGroups.roads);

    const loadedTerrain = await loadTerrainObject({
      hasGlb: ep.hasGlb,
      glbUrl: ep.glbUrl,
      loadGlbAuth,
      fallbackTerrainGrid: newReplay.viewerContext.fallbackTerrainGrid,
      terrainGroup: layerGroups.terrain,
      onStatus: (msg) => { statusEl.textContent = msg; },
    });
    const terrainObject = loadedTerrain.terrainObject;
    const box = loadedTerrain.box;
    sceneCenter = loadedTerrain.sceneCenter;
    sceneSize = loadedTerrain.sceneSize;
    terrainMinY = loadedTerrain.terrainMinY;
    fitSunShadow(box);

    if (
      (newReplay.environment?.enrichment?.gebco?.seaFraction ?? 0) > 0 ||
      newReplay.environment?.biome === 'industrial_coast' ||
      newReplay.viewerContext?.hasCoastalSea ||
      box.min.y < -0.5
    ) {
      coastalWater = buildCoastalWater(newReplay.viewerContext?.boundsEnu, -0.3);
      if (coastalWater) layerGroups.terrain.add(coastalWater.mesh);
    }

    // Optional Sentinel-2 optical texture drape
    if (ep.hasImagery && terrainObject) {
      try {
        statusEl.textContent = 'Draping Sentinel-2 optical imagery…';
        const rawImg = await (await fetch(ep.imageryUrl, { headers: apiHeaders() })).json();
        const imgData = rawImg?.data || rawImg;
        if (await drapeImageryOnTerrain(terrainObject, imgData, newReplay.viewerContext.origin, layerGroups.imagery, renderer)) {
          document.getElementById('tog-imagery').disabled = false;
        }
      } catch (e) {
        console.warn('Optical drape skipped:', e);
      }
    } else {
      document.getElementById('tog-imagery').checked = false;
      document.getElementById('tog-imagery').disabled = true;
    }

    // Batched architectural PBR 3D building volumes (binary EMADBLD1 preferred, JSON fallback)
    buildingsHandle = await mountBuildingsLayer({
      buildingsUrl: ep.buildingsUrl,
      headers: apiHeaders(),
      fallbackBuildings: newReplay.viewerContext.buildings || [],
      targetGroup: layerGroups.buildings,
      options: {
        opacity: 1.0,
        colorMode: buildingColorMode,
        nightFactor: getSkyPreset().nightFactor,
      },
    });

    // Photorealistic / local OGC 3D Tiles 1.1 bridge controller
    latestOriginLonLatH = newReplay.viewerContext?.origin || null;
    latestTilesDefaultUrl = ep.serviceMode ? `${API_BASE}/runs/${encodeURIComponent(ep.jobId)}/tiles3d/tileset.json` : null;
    await tiles3dController.refreshForRun();

    // Conformed 3D asphalt road ribbons with OSM road-class hierarchy + Riyadh street props
    const roadsList = newReplay.viewerContext.roads || [];
    const roadMesh = createConformedRoadMesh(roadsList, {
      widthM: 5.8,
      yLift: 0.6,
    });
    if (roadMesh) {
      layerGroups.roads.add(roadMesh);
    }
    urbanPropsHandle = createUrbanPropsLayer(roadsList, { maxPalms: 850, maxPoles: 650 });
    if (urbanPropsHandle) {
      urbanPropsHandle.setNightFactor(getSkyPreset().nightFactor);
      layerGroups.roads.add(urbanPropsHandle.group);
    }
    trafficFlowHandle = createTrafficFlowLayer(roadsList, { maxVehicles: 140 });
    if (trafficFlowHandle) {
      trafficFlowHandle.setNightFactor(getSkyPreset().nightFactor);
      layerGroups.roads.add(trafficFlowHandle.group);
    }
  }

  let activeViewScope = new URLSearchParams(window.location.search).get('view') === 'operator' ? 'operator' : 'debrief';

  function syncViewScopeButtons(noteText = '') {
    const btnOp = document.getElementById('btn-view-operator');
    const btnDeb = document.getElementById('btn-view-debrief');
    const noteEl = document.getElementById('view-scope-note');
    if (btnOp) btnOp.classList.toggle('active', activeViewScope === 'operator');
    if (btnDeb) btnDeb.classList.toggle('active', activeViewScope === 'debrief');
    if (noteEl) {
      if (noteText) {
        noteEl.textContent = noteText;
        noteEl.style.display = 'block';
      } else if (activeViewScope === 'operator') {
        noteEl.textContent = 'EXERCISE_OBSERVATION ONLY — Sealed threat truth & evaluation stripped on server.';
        noteEl.style.display = 'block';
      } else {
        noteEl.style.display = 'none';
      }
    }
  }

  // ── Load a Replay Bundle (supports initial load AND live What-If hot reloads!) ──
  async function loadRunBundle(ep, preserveCamera = false) {
    endpoints = ep;
    const sep = ep.replayUrl.includes('?') ? '&' : '?';
    const scopedUrl = ep.serviceMode ? `${ep.replayUrl}${sep}view=${encodeURIComponent(activeViewScope)}` : ep.replayUrl;
    let repRes = await fetch(scopedUrl, { headers: apiHeaders(), cache: 'no-store' });
    let scopeNote = '';
    if (repRes.status === 403 && activeViewScope === 'debrief') {
      activeViewScope = 'operator';
      scopeNote = 'Debrief truth requires sim.truth.read authorization — showing Operator COP (EXERCISE_OBSERVATION).';
      repRes = await fetch(`${ep.replayUrl}${sep}view=operator`, { headers: apiHeaders(), cache: 'no-store' });
    }
    if (!repRes.ok) throw new Error(`Replay load failed (HTTP ${repRes.status})`);
    replay = await repRes.json();
    if (replay.truthRedacted) activeViewScope = 'operator';
    syncViewScopeButtons(scopeNote);
    await Promise.all([
      loadEnvironmentGeometry(replay, ep),
      simAssets.preloadRoles([
        'ballistic_missile',
        'cruise_missile',
        'one_way_uav',
        'interceptor',
        'radar',
        'tier1_sam',
        'civilian_airliner',
        'commercial_vessel',
        'municipal_barrier_clean',
        'municipal_barrier_dusty',
        'traffic_cone',
        'debris_marker',
      ]),
    ]);
    const glbBadge = document.getElementById('glb-asset-status');
    if (glbBadge) {
      const st = simAssets.getStats();
      glbBadge.textContent = st.loadedRoles > 0
        ? `(${st.loadedRoles} GLB · ${st.loadedTrellis} TRELLIS)`
        : '(fallback)';
    }

    // Populate run switcher
    if (ep.serviceMode && ep.allRuns.length > 0) {
      const sel = document.getElementById('run-switcher');
      sel.style.display = 'block';
      sel.innerHTML = '';
      for (const r of ep.allRuns.filter((x) => x.status === 'completed')) {
        const opt = document.createElement('option');
        opt.value = r.jobId;
        const pct = r.comparison?.safeWindowVsEarliest?.urbanExposureReductionPct;
        const tag = pct != null ? ` (${pct >= 0 ? '-' : '+'}${Math.abs(pct).toFixed(0)}% exp)` : '';
        opt.textContent = `${r.jobId.slice(-6)} · ${r.mode} · seed ${r.seed}${tag}`;
        if (r.jobId === ep.jobId) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.onchange = async () => {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set('run', sel.value);
        window.history.pushState({}, '', nextUrl.toString());
        const nextEp = await resolveDataEndpoints(sel.value);
        if (nextEp) {
          await loadRunBundle(nextEp, true);
          hideLoading();
        }
      };
    }

    // Populate header & What-If inputs from replay.sourceDraft
    document.getElementById('scenario-title').textContent = replay.title;
    document.getElementById('scenario-meta').textContent =
      `Env ${replay.environment.profileId} · manifest ${replay.environment.manifestSha256.slice(0, 12)}… · ${ep.jobId || 'static'}`;

    const firstRunObj = replay.runs[Object.keys(replay.runs)[0]];
    const threatKind = firstRunObj?.threatKind || 'one_way_uav';
    const wcProv = replay.worldContext?.provenance || null;
    const wcBadgeCls = (b) => (b === 'OBSERVED' ? 'good' : b === 'SYNTHETIC' ? 'warn' : '');
    const wcHtml = wcProv
      ? `<span class="badge ${wcProv.mode === 'synthetic_baseline' ? 'warn' : 'good'}">WORLD: ${wcProv.mode.replaceAll('_', ' ')}</span>` +
        (wcProv.badges || [])
          .filter((b) => b.badge && b.badge !== 'NONE')
          .map((b) => `<span class="badge ${wcBadgeCls(b.badge)}" title="${b.origin || ''}">${b.layer.toUpperCase()}: ${b.badge}</span>`)
          .join('')
      : '';
    document.getElementById('badges').innerHTML =
      `<span class="badge">${threatKind.replaceAll('_', ' ')}</span>` +
      `<span class="badge">${replay.environment.buildingCount} buildings</span>` +
      `<span class="badge warn">${replay.atmosphere.derivedOrigin}</span>` +
      wcHtml;

    let draftForWhatIf = replay.sourceDraft || null;
    const wiStatus = document.getElementById('whatif-status');
    if (!draftForWhatIf && ep.serviceMode) {
      try {
        const [envRes, healthRes] = await Promise.all([apiFetch('/environments'), apiFetch('/health')]);
        const envList = envRes.ok ? (await envRes.json()).environments || [] : [];
        const healthDoc = healthRes.ok ? await healthRes.json() : null;
        const matched = envList.find((e) => e.manifestSha256 === replay.environment?.manifestSha256) || envList[0];
        if (matched?.defaults) {
          draftForWhatIf = { ...matched.defaults, environmentId: matched.id };
          replay.sourceDraft = draftForWhatIf;
        }
        if (healthDoc?.engineVersion === 'emad-sim-py-0.1.0') {
          wiStatus.textContent = 'Running engine v0.1.0 — restart task dev for v0.2.0 ballistic, kinetic hazard & optimizer chart.';
        }
      } catch {
        // ignore fallback fetch error
      }
    }
    if (draftForWhatIf) {
      const sd = draftForWhatIf;
      document.getElementById('wi-kind').value = sd.threat?.kind || 'one_way_uav';
      document.getElementById('wi-speed').value = sd.threat?.speedMps ?? 68;
      document.getElementById('wi-apogee').value = sd.threat?.ballisticApogeeM ?? 1400;
      document.getElementById('wi-int-speed').value = sd.launcher?.speedMps ?? 295;
      document.getElementById('wi-frags').value = sd.shrapnel?.fragmentCount ?? 220;
      document.getElementById('wi-wind-scale').value = sd.atmosphere?.windScale ?? 1.0;
      document.getElementById('wi-wind-e').value = sd.atmosphere?.windAddEnuMps?.[0] ?? 0;
      document.getElementById('wi-wind-n').value = sd.atmosphere?.windAddEnuMps?.[1] ?? 0;
      document.getElementById('wi-seed').value = sd.seed ?? 20261125;
      document.getElementById('btn-whatif-run').disabled = !ep.serviceMode || Boolean(replay.truthRedacted);
      if (replay.truthRedacted) {
        wiStatus.textContent = 'Switch to Evaluator Debrief to edit sealed threat waypoints & run What-If.';
      }
    } else {
      document.getElementById('btn-whatif-run').disabled = true;
    }

    // Wind table
    document.getElementById('wind-table').innerHTML = replay.windProfile
      .map(
        (w) =>
          `${String(w.altitudeAglM).padStart(4, ' ')}m AGL: ` +
          `E ${w.windEnuMps[0] >= 0 ? '+' : ''}${w.windEnuMps[0].toFixed(1)}, ` +
          `N ${w.windEnuMps[1] >= 0 ? '+' : ''}${w.windEnuMps[1].toFixed(1)} m/s (${w.speedMps.toFixed(1)} m/s)`
      )
      .join('<br/>');

    // Compute surface ERA5 wind vector in Three.js coordinates for volumetric smoke plumes
    const w0 = (replay.windProfile || [])[0];
    if (w0 && Array.isArray(w0.windEnuMps)) {
      surfaceWindVec = enuToThree([w0.windEnuMps[0], w0.windEnuMps[1], 0]);
    } else {
      surfaceWindVec = new THREE.Vector3(6, 0, -2);
    }

    // Rebuild static scenario sites (radar, launcher, protected zone, coverage fan, wind arrows, civilian airliners)
    disposeGroup(layerGroups.staticSites);
    disposeGroup(layerGroups.coverage);
    disposeGroup(layerGroups.wind);
    smokeSystem.clear();
    dustSystem.clear();
    scorchSystem.clear();
    civilianActors = [];

    for (const ct of replay.civilianTraffic || []) {
      const grp = new THREE.Group();
      const isAir = ct.kind !== 'commercial_vessel';
      const procHull = new THREE.Group();
      const body = new THREE.Mesh(
        isAir ? new THREE.ConeGeometry(24, 90, 6) : new THREE.BoxGeometry(28, 16, 75),
        new THREE.MeshStandardMaterial({
          color: isAir ? 0xe0f2fe : 0x5eead4,
          emissive: isAir ? 0x0284c7 : 0x0f766e,
          emissiveIntensity: 0.45,
          roughness: 0.3,
        })
      );
      if (isAir) body.rotation.x = Math.PI / 2;
      procHull.add(body);
      if (isAir) {
        const wing = new THREE.Mesh(
          new THREE.BoxGeometry(115, 4, 22),
          new THREE.MeshStandardMaterial({ color: 0xbae6fd, emissive: 0x0369a1, emissiveIntensity: 0.3 })
        );
        procHull.add(wing);
      }
      const civilMesh = simAssets.instantiate(isAir ? 'civilian_airliner' : 'commercial_vessel', {
        fallbackNode: procHull,
        accentColor: isAir ? 0x38bdf8 : 0x5eead4,
      });
      grp.add(civilMesh);
      const sRad = ct.safety_radius_m || (isAir ? 1500 : 400);
      const sHalfH = ct.safety_half_height_m || (isAir ? 450 : 120);
      const safetyCyl = createTacticalCylinderVolume(sRad, sHalfH * 2, isAir ? 0x38bdf8 : 0x14b8a6, {
        baseAlpha: 0.008,
        rimAlpha: 0.06,
        ringOpacity: 0.36,
        segments: 64,
      });
      grp.add(safetyCyl);
      const gapHalo = new THREE.Mesh(
        new THREE.RingGeometry(0.84, 1.0, 40),
        new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.65, side: THREE.DoubleSide, depthWrite: false })
      );
      gapHalo.rotation.x = -Math.PI / 2;
      gapHalo.visible = false;
      grp.add(gapHalo);
      layerGroups.staticSites.add(grp);
      if (ct.samples && ct.samples.length >= 2) {
        const pathPts = ct.samples.map((s) => enuToThree(s.enu));
        const pathLine = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(pathPts),
          new THREE.LineDashedMaterial({ color: isAir ? 0x7dd3fc : 0x2dd4bf, dashSize: 90, gapSize: 55, transparent: true, opacity: 0.45 })
        );
        pathLine.computeLineDistances();
        layerGroups.staticSites.add(pathLine);
      }
      civilianActors.push({ track: ct, group: grp, gapHalo });
    }

    // Public Evidence Hazards (FIRMS 3D smoke plumes + EONET/USGS surface footprints)
    for (const hz of replay.worldContext?.hazards || []) {
      if (!hz.centerEnu) continue;
      const hp = enuToThree(hz.centerEnu);
      const r = Math.max(80, Number(hz.radiusM || 450));
      if (hz.kind === 'thermal_smoke_plume') {
        const topAgl = Math.max(200, Number(hz.plumeTopAglM || 650));
        // Replace neon cylinder with normal-blended wind-drifted volumetric smoke plume
        smokeSystem.addEmitter({
          origin: new THREE.Vector3(hp.x, hp.y + 8, hp.z),
          windVec: surfaceWindVec,
          startTimeS: 0,
          puffCount: 16,
          lifetimeS: 10.5,
          baseScale: Math.max(36, r * 0.25),
          maxScale: Math.max(120, r * 0.72),
          riseSpeed: Math.max(14, topAgl / 16),
          colorHex: 0x4b4844,
          maxOpacity: 0.44,
        });
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(Math.max(10, r - 12), r, 48),
          new THREE.MeshBasicMaterial({ color: 0xd97706, side: THREE.DoubleSide, transparent: true, opacity: 0.55, depthWrite: false })
        );
        ring.rotation.x = -Math.PI / 2;
        ring.position.set(hp.x, hp.y + 5, hp.z);
        layerGroups.staticSites.add(ring);
      } else {
        const col = hz.kind === 'flood_closure' ? 0x0ea5e9 : 0xe11d48;
        const ring = new THREE.Mesh(
          new THREE.RingGeometry(Math.max(10, r - 18), r, 48),
          new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide, transparent: true, opacity: 0.72 })
        );
        ring.rotation.x = -Math.PI / 2;
        ring.position.set(hp.x, hp.y + 10, hp.z);
        layerGroups.staticSites.add(ring);
        const disc = new THREE.Mesh(
          new THREE.CircleGeometry(r, 36),
          new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide, transparent: true, opacity: 0.16, depthWrite: false })
        );
        disc.rotation.x = -Math.PI / 2;
        disc.position.set(hp.x, hp.y + 7, hp.z);
        layerGroups.staticSites.add(disc);
      }
    }

    radarPos = enuToThree(replay.radarPositionEnu);
    const launcherPos = enuToThree(replay.launcherPositionEnu);
    const protCenter = enuToThree(replay.protectedZone.centerEnu);
    const protRadius = replay.protectedZone.radiusM;

    const firstThreatStart = firstRunObj?.truth?.threatTrajectory?.[0]
      ? enuToThree(firstRunObj.truth.threatTrajectory[0].enu)
      : sceneCenter;

    layerGroups.staticSites.add(createTacticalSitePad(radarPos, { radius: 22, accentColor: 0x58d5ff }));
    const radarObj = createRadarStation(new THREE.Vector3(0, 0, 0));
    const radarAsset = simAssets.instantiate('radar', {
      fallbackNode: radarObj.root,
      accentColor: 0x58d5ff,
    });
    radarAsset.position.copy(radarPos);
    radarRotor = radarObj.rotor;
    radarArticulatedDish = radarAsset.userData.articulatedNodes?.dish || radarAsset.userData.articulatedNodes?.rotor || null;
    layerGroups.staticSites.add(radarAsset);

    layerGroups.staticSites.add(createTacticalSitePad(launcherPos, { radius: 24, accentColor: 0x69f0ae }));
    const procLauncher = createLauncherStation(new THREE.Vector3(0, 0, 0), firstThreatStart.clone().sub(launcherPos));
    const launcherAsset = simAssets.instantiate('tier1_sam', {
      fallbackNode: procLauncher,
      accentColor: 0x69f0ae,
    });
    launcherAsset.position.copy(launcherPos);
    launcherPosRef.copy(launcherPos);
    launcherAssetRef = launcherAsset;
    const dirToThreat = new THREE.Vector3().subVectors(firstThreatStart, launcherPos);
    launcherAsset.rotation.y = Math.atan2(dirToThreat.x, dirToThreat.z);
    layerGroups.staticSites.add(launcherAsset);

    const protVolume = createTacticalCylinderVolume(protRadius, 125, 0xd946ef, {
      baseAlpha: 0.012,
      rimAlpha: 0.08,
      ringOpacity: 0.55,
      segments: 64,
    });
    protVolume.position.copy(protCenter).add(new THREE.Vector3(0, 62.5, 0));
    layerGroups.staticSites.add(protVolume);

    // Modern C2 Radar LOS coverage fan
    const ringPts = [];
    for (const ray of replay.radarCoverageRing || []) {
      ringPts.push(enuToThree(ray.edgeEnu));
    }
    if (ringPts.length > 2) {
      layerGroups.coverage.add(createRadarCoverageOverlay(radarPos, ringPts, 0x58d5ff));
    }

    // Modern C2 animated ERA5 Wind streamlines
    const bounds = replay.environment.boundsEnu;
    const anchorE = (bounds.eastMin + bounds.eastMax) * 0.5;
    const anchorN = (bounds.northMin + bounds.northMax) * 0.5;
    windStreamlines = createWindStreamlines(replay.windProfile || [], anchorE, anchorN, enuToThree);
    layerGroups.wind.add(windStreamlines.group);

    policyNames = Object.keys(replay.runs);
    const nextPolicy = policyNames.includes(activePolicy)
      ? activePolicy
      : (policyNames.includes('safe_window') ? 'safe_window' : policyNames[0]);
    buildPolicyScene(nextPolicy);
    applyZScale(zScale);

    if (!preserveCamera) {
      setCamOverview(false);
    }
    statusEl.textContent = ep.hasGlb
      ? 'Verified terrain GLB loaded · click impacts or optimizer orbs to inspect'
      : 'Heightfield terrain loaded · click impacts to inspect';
  }

  function buildPolicyScene(policyKey) {
    activePolicy = policyKey;
    currentRun = replay.runs[policyKey];
    disposeGroup(layerGroups.truth);
    disposeGroup(layerGroups.obs);
    disposeGroup(layerGroups.shrapnel);
    disposeGroup(layerGroups.roadBarriers);
    disposeGroup(layerGroups.optimizer);
    disposeGroup(layerGroups.ghostCompare);
    disposeGroup(layerGroups.guides);
    inspCard.classList.remove('visible');

    fragMeshes = [];
    impactMeshes = [];
    firstRoadBarrierS = Infinity;
    obsDotObjects = [];
    pickableObjects = [];

    const tr = currentRun.truth || null;
    const ownIntTraj = tr?.interceptorTrajectory || currentRun.ownForceTelemetry?.interceptorTrajectory || [];
    const obs = currentRun.observations || { detections: [], tracks: [] };
    const ev = currentRun.evaluation || null;
    const rawEvents = currentRun.timelineEvents || {};
    const events = {
      firstDetectionS: rawEvents.firstDetectionS ?? (obs.detections?.length ? obs.detections[0].tS : null),
      launchS: rawEvents.launchS ?? (tr?.intercept?.launchTimeS ?? (ownIntTraj.length ? ownIntTraj[0].tS : null)),
      interceptS: rawEvents.interceptS ?? (tr?.intercept?.intercepted ? tr.intercept.interceptTimeS : null),
      lastImpactS:
        rawEvents.lastImpactS ??
        (tr?.intercept?.intercepted && tr.shrapnel?.footprint?.maxFallTimeS != null
          ? Number((tr.intercept.interceptTimeS + tr.shrapnel.footprint.maxFallTimeS).toFixed(1))
          : null),
    };

    const lastObsT = obs.tracks?.length ? obs.tracks[obs.tracks.length - 1].tS : 30;
    const lastOwnIntT = ownIntTraj.length ? ownIntTraj[ownIntTraj.length - 1].tS : 0;
    const lastThreatT = tr?.threatTrajectory?.length ? tr.threatTrajectory[tr.threatTrajectory.length - 1].tS : Math.max(lastObsT, lastOwnIntT, 30);
    const fallT = tr?.shrapnel ? tr.shrapnel.footprint.maxFallTimeS : 0;
    const intT = tr?.intercept?.intercepted ? tr.intercept.interceptTimeS : lastThreatT;
    maxTime = Math.max(lastThreatT, intT + fallT, lastOwnIntT) + 2.0;

    const slider = document.getElementById('time-slider');
    slider.max = maxTime.toFixed(1);
    simTime = 0;
    slider.value = '0';

    // 1. Restrained Lattice-style path ribbons + subtle altitude drop-lines + progressive trails
    threatLineCoords = (tr?.threatTrajectory || []).map((s) => enuToThree(s.enu));
    if (threatLineCoords.length > 1) {
      const guideRibbon = createTacticalRibbon(threatLineCoords, 0xd94154, { radius: 1.2, opacity: 0.46 });
      if (guideRibbon) layerGroups.guides.add(guideRibbon);
      const dropLines = createAltitudeDropLines(threatLineCoords, terrainMinY, 0xd94154, { opacity: 0.18 });
      if (dropLines) layerGroups.guides.add(dropLines);

      const progGeom = new THREE.BufferGeometry().setFromPoints(threatLineCoords);
      progGeom.setDrawRange(0, 0);
      activeThreatLine = new THREE.Line(progGeom, new THREE.LineBasicMaterial({ color: 0xe63950 }));
      layerGroups.truth.add(activeThreatLine);
    } else {
      activeThreatLine = null;
    }

    const threatRole = currentRun.threatKind || 'one_way_uav';
    threatModel = simAssets.instantiate(threatRole, {
      fallbackNode: createThreatModel(threatRole),
      accentColor: 0xd94154,
    });
    threatModel.visible = false;
    layerGroups.truth.add(threatModel);

    // Radar LOS beam
    losLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([radarPos.clone(), radarPos.clone()]),
      new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.62 })
    );
    losLine.visible = false;
    layerGroups.truth.add(losLine);

    // Interceptor trail & oriented missile model (permitted own-force telemetry in both Operator & Debrief views)
    intLineCoords = ownIntTraj.map((s) => enuToThree(s.enu));
    if (intLineCoords.length > 1) {
      const guideRibbon = createTacticalRibbon(intLineCoords, 0x2eb872, { radius: 1.1, opacity: 0.50 });
      if (guideRibbon) layerGroups.guides.add(guideRibbon);
      const dropLines = createAltitudeDropLines(intLineCoords, terrainMinY, 0x2eb872, { opacity: 0.18 });
      if (dropLines) layerGroups.guides.add(dropLines);

      const progGeom = new THREE.BufferGeometry().setFromPoints(intLineCoords);
      progGeom.setDrawRange(0, 0);
      activeIntLine = new THREE.Line(progGeom, new THREE.LineBasicMaterial({ color: 0x2eb872 }));
      layerGroups.obs.add(activeIntLine);
    } else {
      activeIntLine = null;
    }
    interceptorModel = simAssets.instantiate('interceptor', {
      fallbackNode: createInterceptorModel(),
      accentColor: 0x69f0ae,
    });
    interceptorModel.visible = false;
    layerGroups.obs.add(interceptorModel);

    // Multi-ring intercept flash + expanding shockwave
    const burst = createInterceptBurst(0xfff5cc, 0xffca63);
    burstMesh = burst.core;
    shockRingMesh = burst.shockRing;
    if (tr?.intercept?.intercepted) {
      const ip = enuToThree(tr.intercept.interceptEnu);
      burstMesh.position.copy(ip);
      shockRingMesh.position.copy(ip);
    }
    burstMesh.visible = false;
    shockRingMesh.visible = false;
    layerGroups.shrapnel.add(burstMesh, shockRingMesh);

    // 2. EXERCISE_OBSERVATION: noisy detections & estimated track
    for (const d of obs.detections) {
      const m = createRadarObsReticle(0x58d5ff);
      m.position.copy(enuToThree(d.measuredEnu));
      m.visible = false;
      layerGroups.obs.add(m);
      obsDotObjects.push({ mesh: m, deliverS: d.deliverS });
    }
    if (obs.tracks.length > 1) {
      layerGroups.obs.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(obs.tracks.map((tk) => enuToThree(tk.estimatedEnu))),
          new THREE.LineBasicMaterial({ color: 0x58d5ff, transparent: true, opacity: 0.55 })
        )
      );
    }
    trackHeadMesh = new THREE.Mesh(
      new THREE.OctahedronGeometry(24, 0),
      new THREE.MeshBasicMaterial({ color: 0x58d5ff, wireframe: true })
    );
    trackHeadMesh.visible = false;
    layerGroups.obs.add(trackHeadMesh);

    // 3. Safe-Window Optimizer Candidate Orbs in 3D + Cost Mini-Chart
    const feasibleCands = (currentRun.optimizerCandidates || []).filter((c) => c.feasible && c.predictedInterceptEnu);
    const optSection = document.getElementById('optimizer-section');
    const candChart = document.getElementById('cand-chart');
    if (feasibleCands.length > 0) {
      optSection.style.display = 'block';
      candChart.innerHTML = '';
      const maxCost = Math.max(...feasibleCands.map((c) => c.objectiveCost), 0.1);
      for (const c of feasibleCands) {
        const norm = c.objectiveCost / maxCost;
        const colHex = c.selected ? 0x69f0ae : (norm > 0.66 ? 0xff5c72 : (norm > 0.33 ? 0xffca63 : 0x58d5ff));
        const pos = enuToThree(c.predictedInterceptEnu);
        const inspectData = {
          title: c.selected ? `★ Selected Safe Window (t=${c.predictedInterceptS}s)` : `Candidate Window (t=${c.predictedInterceptS}s)`,
          items: [
            ['Launch Time', `${c.candidateLaunchS}s`],
            ['Est. Intercept', `${c.predictedInterceptS}s`],
            ['Cost Score', `${c.objectiveCost.toFixed(3)}`],
            ['Preview Bldg Hits', `${c.previewBuildingHits}`],
            ['Preview Road Hits', `${c.previewRoadHits}`],
            ['Wind Drift', `${c.previewDriftM.toFixed(0)} m`],
          ],
        };
        const { group: gate, pickTarget } = createSafeWindowGate(colHex, c.selected, inspectData);
        gate.position.copy(pos);
        layerGroups.optimizer.add(gate);
        pickableObjects.push(pickTarget);

        // Bar in HUD mini-chart
        const bar = document.createElement('div');
        bar.className = `cand-bar ${c.selected ? 'selected' : ''}`;
        bar.style.height = `${Math.max(16, Math.round((c.objectiveCost / maxCost) * 100))}%`;
        bar.style.background = `#${colHex.toString(16).padStart(6, '0')}`;
        bar.title = `Launch t=${c.candidateLaunchS}s · Intercept t=${c.predictedInterceptS}s · Cost ${c.objectiveCost.toFixed(3)} · Preview bldg=${c.previewBuildingHits}`;
        bar.onclick = () => {
          animateCameraTo(pos, new THREE.Vector3(700, 620, 800));
          showInspection(inspectData);
        };
        candChart.appendChild(bar);
      }
    } else {
      optSection.style.display = 'none';
    }

    // 4. Dual-Policy Ghost Comparison Overlay (shows the OTHER policy's 90% ellipse & intercept!)
    for (const otherName of policyNames) {
      if (otherName === activePolicy) continue;
      const otherRun = replay.runs[otherName];
      const oIntr = otherRun?.truth?.intercept;
      const oFp = otherRun?.truth?.shrapnel?.footprint;
      const ghostCol = otherName === 'earliest' ? 0xff425c : 0x45f09e;
      if (oFp) {
        layerGroups.ghostCompare.add(buildEllipseLine(oFp, ghostCol, true));
      }
      if (oIntr?.intercepted && oIntr.interceptEnu) {
        const marker = new THREE.Mesh(
          new THREE.OctahedronGeometry(30, 0),
          new THREE.MeshBasicMaterial({ color: ghostCol, wireframe: true })
        );
        marker.position.copy(enuToThree(oIntr.interceptEnu));
        marker.userData.inspect = {
          title: `Comparison Ghost: ${otherName}`,
          items: [
            ['Intercept', `t=${oIntr.interceptTimeS}s`],
            ['Alt AGL', `${oIntr.interceptAglM?.toFixed(0) ?? '—'} m`],
            ['Bldg Hits', `${otherRun.evaluation.shrapnelExposure?.buildingHits ?? '—'}`],
          ],
        };
        layerGroups.ghostCompare.add(marker);
        pickableObjects.push(marker);
      }
    }

    // 4b. Interceptor boost-phase exhaust smoke ribbon along initial launch arc
    const boostTraj = tr?.interceptorTrajectory || obs?.ownInterceptorTrajectory || [];
    if (boostTraj.length >= 2) {
      const boostStep = Math.max(1, Math.floor(Math.min(boostTraj.length, 16) / 4));
      for (let bi = 0; bi < Math.min(boostTraj.length, 16); bi += boostStep) {
        const bp = boostTraj[bi];
        if (!bp?.enu) continue;
        smokeSystem.addEmitter({
          origin: enuToThree(bp.enu),
          windVec: surfaceWindVec,
          startTimeS: Number(bp.tS ?? 0),
          puffCount: 6,
          lifetimeS: 6.5,
          baseScale: 12,
          maxScale: 52,
          riseSpeed: 3.5,
          colorHex: 0xd8d5ce,
          maxOpacity: 0.34,
          burst: true,
        });
      }
    }

    // 5. Shrapnel trails, volumetric airburst/impact smoke plumes, clickable impacts & 90% ellipse
    if (tr?.intercept?.intercepted && tr.shrapnel) {
      // Normal-blended airburst smoke cloud drifting downwind from intercept point
      const ip = enuToThree(tr.intercept.interceptEnu);
      smokeSystem.addEmitter({
        origin: ip,
        windVec: surfaceWindVec,
        startTimeS: tr.intercept.interceptTimeS,
        puffCount: 14,
        lifetimeS: 9.5,
        baseScale: 28,
        maxScale: 135,
        riseSpeed: 6,
        colorHex: 0xc2beb6,
        maxOpacity: 0.46,
        burst: true,
      });

      const classColor = { heavy: 0xc93b4b, medium: 0xd99b38, light: 0x629bb8 };
      for (const trail of tr.shrapnel.trails) {
        const pts = trail.points.map((p) => enuToThree([p[1], p[2], p[3]]));
        const col = classColor[trail.class] || 0xd99b38;
        const lineGeom = new THREE.BufferGeometry().setFromPoints(pts);
        lineGeom.setDrawRange(0, 0);
        const trailLine = new THREE.Line(
          lineGeom,
          new THREE.LineBasicMaterial({
            color: col,
            transparent: true,
            opacity: trail.hazardous ? 0.28 : 0.12,
          })
        );
        layerGroups.shrapnel.add(trailLine);

        const fMesh = new THREE.Mesh(
          new THREE.OctahedronGeometry(trail.class === 'heavy' ? 3.2 : 2.1, 0),
          new THREE.MeshBasicMaterial({ color: col })
        );
        fMesh.visible = false;
        layerGroups.shrapnel.add(fMesh);
        fragMeshes.push({ mesh: fMesh, line: trailLine, points: trail.points });
      }

      const catColor = {
        building: 0xe0314b,
        road: 0xe0862b,
        protected_zone: 0xd946ef,
        open: 0x38b872,
      };
      for (const imp of tr.shrapnel.impacts) {
        const radius = imp.hazardous ? (imp.category === 'open' ? 11 : 16) : (imp.category === 'open' ? 8 : 11);
        const inspectData = {
          title: `${imp.id.toUpperCase()} · ${imp.hazardous ? 'HAZARDOUS IMPACT (≥80 J)' : 'Light Debris'}`,
          items: [
            ['Origin', imp.origin === 'interceptor' ? 'Interceptor' : 'Threat'],
            ['Class / Mass', `${imp.class} (${imp.massKg ?? '?'} kg)`],
            ['Impact Speed', `${imp.impactSpeedMps ?? '?'} m/s`],
            ['Kinetic Energy', `${imp.impactEnergyJ != null ? imp.impactEnergyJ.toLocaleString() : '?'} J`],
            ['Surface Hit', imp.category.replace('_', ' ')],
            ['OSM Feature', imp.buildingSourceId || '—'],
          ],
        };
        const { group: marker, pickTarget } = createImpactMarker(
          catColor[imp.category] || 0xffffff,
          radius,
          Boolean(imp.hazardous),
          inspectData
        );
        const p = enuToThree(imp.enu);
        p.y += 2.2;
        marker.position.copy(p);
        marker.visible = false;
        layerGroups.shrapnel.add(marker);
        pickableObjects.push(pickTarget);
        impactMeshes.push({ mesh: marker, impactAtS: tr.intercept.interceptTimeS + imp.tAfterInterceptS });
      }

      // Spawn realistic wind-drifted dust/smoke plumes at up to 8 highest-energy hazardous ground hits
      const topHazImpacts = [...tr.shrapnel.impacts]
        .filter((imp) => imp.hazardous && Array.isArray(imp.enu) && imp.category !== 'open')
        .sort((a, b) => Number(b.impactEnergyJ || 0) - Number(a.impactEnergyJ || 0))
        .slice(0, 8);
      for (const imp of topHazImpacts) {
        const ipGnd = enuToThree(imp.enu);
        const hitTimeS = tr.intercept.interceptTimeS + Number(imp.tAfterInterceptS || 0);
        smokeSystem.addEmitter({
          origin: new THREE.Vector3(ipGnd.x, ipGnd.y + 4, ipGnd.z),
          windVec: surfaceWindVec,
          startTimeS: hitTimeS,
          puffCount: 8,
          lifetimeS: 7.5,
          baseScale: 14,
          maxScale: 52,
          riseSpeed: 7.5,
          colorHex: imp.category === 'building' ? 0x4a4743 : 0x8a7d6a,
          maxOpacity: 0.36,
        });
        dustSystem.addImpactRing({
          origin: ipGnd,
          startTimeS: hitTimeS,
          durationS: 4.0,
          maxRadius: imp.category === 'building' ? 48 : 36,
        });
        scorchSystem.addScorch({
          origin: ipGnd,
          startTimeS: hitTimeS,
          radius: imp.category === 'building' ? 16 : 12,
        });
      }

      layerGroups.shrapnel.add(buildEllipseLine(tr.shrapnel.footprint, 0xffca63, false));

      // Instanced municipal road barriers & cones at road shrapnel impact locations
      const roadImpacts = tr.shrapnel.impacts.filter((imp) => imp.category === 'road' && Array.isArray(imp.enu));
      const roadSites = roadImpacts.map((imp) => ({ enu: imp.enu }));
      if (roadSites.length > 0) {
        const dustVis = Number(replay.atmosphere?.visibilityKm ?? 15);
        const variant = dustVis < 5 ? 'municipal_barrier_dusty' : 'municipal_barrier_clean';
        layerGroups.roadBarriers.add(
          simAssets.buildInstancedRoadBarriers(roadSites, { variant, enuToThree })
        );
      }
      const hazDebrisImpacts = tr.shrapnel.impacts.filter((imp) => imp.hazardous && Array.isArray(imp.enu));
      const hazDebrisSites = hazDebrisImpacts.map((imp) => ({ enu: imp.enu }));
      if (hazDebrisSites.length > 0) {
        layerGroups.roadBarriers.add(
          simAssets.buildInstancedDebrisClusters(hazDebrisSites, { enuToThree })
        );
      }
      const barrierImpactTimes = [...roadImpacts, ...hazDebrisImpacts]
        .map((imp) => tr.intercept.interceptTimeS + Number(imp.tAfterInterceptS ?? 0))
        .filter((val) => Number.isFinite(val));
      if (barrierImpactTimes.length > 0) {
        firstRoadBarrierS = Math.min(...barrierImpactTimes);
      }
    }

    // 6. Populate Policy Tabs, Metrics HUD, and Timeline Event Bookmarks
    const tabs = document.getElementById('policy-tabs');
    tabs.innerHTML = '';
    for (const pName of policyNames) {
      const b = document.createElement('button');
      b.className = `btn ${pName === activePolicy ? 'active' : ''}`;
      b.style.flex = '1';
      b.textContent = pName === 'earliest' ? 'Earliest (Baseline)' : 'Safe-Window (Wind-Aware)';
      b.onclick = () => buildPolicyScene(pName);
      tabs.appendChild(b);
    }

    if (ev) {
      const exp = ev.shrapnelExposure || {};
      const fp = ev.shrapnelFootprint || {};
      const ri = ev.roadImpact || {};
      const ad = ev.airspaceDeconfliction || {};
      const intr = ev.interception;
      const sens = ev.sensing;
      const expPct = exp.urbanExposureFraction != null ? (exp.urbanExposureFraction * 100).toFixed(1) + '%' : 'N/A';
      const expCls = exp.urbanExposureFraction != null ? (exp.urbanExposureFraction < 0.15 ? 'good' : exp.urbanExposureFraction > 0.35 ? 'bad' : 'warn') : '';
      const airCls = ad.warningLevel === 'HOLD_FIRE' ? 'bad' : ad.warningLevel === 'ADVISORY' ? 'warn' : 'good';

      document.getElementById('metrics-grid').innerHTML = `
        <div class="metric"><div class="label">Intercept</div><div class="val ${intr.intercepted ? 'good' : 'bad'}">${intr.intercepted ? `t=${intr.interceptTimeS}s` : 'MISS'}</div></div>
        <div class="metric"><div class="label">Intercept Alt</div><div class="val">${intr.interceptAglM != null ? intr.interceptAglM.toFixed(0) + 'm AGL' : '—'}</div></div>
        <div class="metric"><div class="label">Building Hits (≥80J)</div><div class="val ${exp.buildingHits > 10 ? 'bad' : exp.buildingHits > 0 ? 'warn' : 'good'}">${exp.buildingHits ?? '—'}${exp.hazardousBuildingHits != null ? ` (${exp.hazardousBuildingHits})` : ''}</div></div>
        <div class="metric"><div class="label">WorldPop Exposed</div><div class="val ${exp.estimatedPopulationExposed > 25 ? 'bad' : exp.estimatedPopulationExposed > 5 ? 'warn' : 'good'}">${exp.estimatedPopulationExposed != null ? `~${exp.estimatedPopulationExposed.toFixed(1)}` : '—'}</div></div>
        <div class="metric"><div class="label">Road Impact / Detour</div><div class="val ${ri.emergencyDetourDelayS > 60 ? 'warn' : ''}">${ri.blockedRoadKm != null ? `${ri.blockedRoadKm.toFixed(2)}km (+${Math.round(ri.emergencyDetourDelayS || 0)}s)` : `${exp.roadHits ?? '—'} hits`}</div></div>
        <div class="metric"><div class="label">Civil Airspace</div><div class="val ${airCls}">${ad.warningLevel || 'CLEAR'}${ad.closestCallsign ? ` (${ad.closestCallsign})` : ''}</div></div>
        <div class="metric"><div class="label">Urban Exposure</div><div class="val ${expCls}">${expPct}</div></div>
        <div class="metric"><div class="label">Wind Drift</div><div class="val">${fp.driftDistanceM != null ? fp.driftDistanceM.toFixed(0) + 'm' : '—'}</div></div>
        <div class="metric"><div class="label">Hazardous Debris</div><div class="val warn">${exp.hazardousHits != null ? `${exp.hazardousHits}/${exp.total}` : '—'}</div></div>
        <div class="metric"><div class="label">Radar Occlusion</div><div class="val">${(sens.occlusionFraction * 100).toFixed(0)}%</div></div>
      `;
    } else {
      document.getElementById('metrics-grid').innerHTML = `
        <div class="metric"><div class="label">Partition Scope</div><div class="val warn">OBSERVATION</div></div>
        <div class="metric"><div class="label">Detections</div><div class="val">${obs.detections?.length ?? 0}</div></div>
        <div class="metric"><div class="label">Track Updates</div><div class="val">${obs.tracks?.length ?? 0}</div></div>
        <div class="metric"><div class="label">Truth &amp; Eval</div><div class="val warn">SEALED</div></div>
      `;
    }

    const deltaBox = document.getElementById('delta-box');
    const d = replay.comparison?.safeWindowVsEarliest;
    if (d && d.urbanExposureReductionPct != null) {
      deltaBox.style.display = 'block';
      deltaBox.innerHTML =
        `<strong>Safe-Window vs Earliest:</strong> ` +
        `Buildings <b>${d.buildingHitsDelta >= 0 ? '+' : ''}${d.buildingHitsDelta}</b> · ` +
        `Roads <b>${d.roadHitsDelta >= 0 ? '+' : ''}${d.roadHitsDelta}</b> · ` +
        `Exposure <b>${d.urbanExposureReductionPct >= 0 ? '-' : '+'}${Math.abs(d.urbanExposureReductionPct).toFixed(1)}%</b>`;
    } else {
      deltaBox.style.display = 'none';
    }

    // Event bookmark pills + colored ticks on the timeline track
    const pillsDiv = document.getElementById('bookmark-pills');
    const ticksDiv = document.getElementById('timeline-ticks');
    pillsDiv.innerHTML = '';
    ticksDiv.innerHTML = '';
    const marks = [
      { label: 'T0 Ingress', t: 0, color: '#8ea6b8', cls: '' },
      events.firstDetectionS != null ? { label: `Detect ${events.firstDetectionS.toFixed(1)}s`, t: events.firstDetectionS, color: '#58d5ff', cls: '' } : null,
      events.launchS != null ? { label: `Launch ${events.launchS.toFixed(1)}s`, t: events.launchS, color: '#69f0ae', cls: '' } : null,
      events.interceptS != null ? { label: `💥 Intercept ${events.interceptS.toFixed(1)}s`, t: Math.max(0, events.interceptS - 0.8), tickT: events.interceptS, color: '#ffca63', cls: 'intercept' } : null,
      events.lastImpactS != null ? { label: `All Impact ${events.lastImpactS.toFixed(1)}s`, t: events.lastImpactS, color: '#ff5c72', cls: '' } : null,
    ].filter(Boolean);

    for (const mk of marks) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ev-pill ${mk.cls}`;
      btn.textContent = mk.label;
      btn.onclick = () => {
        simTime = mk.t;
        updateAtTime(simTime);
      };
      pillsDiv.appendChild(btn);

      const tick = document.createElement('div');
      tick.className = 'tl-tick';
      tick.style.left = `${Math.min(100, Math.max(0, ((mk.tickT ?? mk.t) / maxTime) * 100))}%`;
      tick.style.background = mk.color;
      ticksDiv.appendChild(tick);
    }

    updateAtTime(0);
  }

  function updateAtTime(t) {
    if (!currentRun) return;
    // Propagate civilian airliners & coastal vessels (supports multi-waypoint playback + reception-gap halo)
    for (const actor of civilianActors) {
      let pos = null;
      let nxt = null;
      const samps = actor.track.samples;
      if (samps && samps.length >= 2) {
        let i0 = 0;
        for (let i = 0; i < samps.length - 1; i++) {
          if (samps[i].tS <= t) i0 = i;
          else break;
        }
        const s0 = samps[i0];
        const s1 = samps[Math.min(i0 + 1, samps.length - 1)];
        const dt = Math.max(1e-4, (s1.tS ?? 0) - (s0.tS ?? 0));
        const u = Math.max(0, Math.min(1, (t - (s0.tS ?? 0)) / dt));
        pos = enuToThree([
          s0.enu[0] + (s1.enu[0] - s0.enu[0]) * u,
          s0.enu[1] + (s1.enu[1] - s0.enu[1]) * u,
          s0.enu[2] + (s1.enu[2] - s0.enu[2]) * u,
        ]);
        nxt = pos.clone().add(enuToThree([
          s1.enu[0] - s0.enu[0],
          s1.enu[1] - s0.enu[1],
          s1.enu[2] - s0.enu[2],
        ]));
      } else {
        const s = actor.track.start_enu;
        const v = actor.track.vel_enu;
        pos = enuToThree([s[0] + v[0] * t, s[1] + v[1] * t, s[2] + v[2] * t]);
        nxt = enuToThree([s[0] + v[0] * (t + 1), s[1] + v[1] * (t + 1), s[2] + v[2] * (t + 1)]);
      }
      actor.group.position.copy(pos);
      if (pos.distanceToSquared(nxt) > 1e-4) actor.group.lookAt(toWorldPos(nxt));
      if (actor.gapHalo) {
        let inGap = false;
        let unc = 0;
        for (const gp of actor.track.gaps || []) {
          if (t >= gp.fromS && t <= gp.toS) {
            inGap = true;
            const elapsed = Math.max(0, t - gp.fromS);
            unc = actor.track.kind === 'commercial_vessel' ? Math.min(450, 6 * elapsed) : Math.min(1800, 35 * elapsed);
            break;
          }
        }
        actor.gapHalo.visible = inGap;
        if (inGap) {
          const pulse = 1 + 0.08 * Math.sin(t * 5.0);
          const rad = Math.max(180, unc) * pulse;
          actor.gapHalo.scale.set(rad, rad, 1);
        }
      }
    }
    const tr = currentRun.truth || null;
    const ownIntTraj = tr?.interceptorTrajectory || currentRun.ownForceTelemetry?.interceptorTrajectory || [];
    const obs = currentRun.observations || { detections: [], tracks: [] };
    const intT = tr?.intercept?.intercepted ? tr.intercept.interceptTimeS : Infinity;

    // Threat position, orientation & progressive trail (only in Evaluator Debrief)
    const th = tr?.threatTrajectory?.length ? interpTrajectory(tr.threatTrajectory, Math.min(t, intT)) : null;
    if (th && t <= intT) {
      threatModel.visible = true;
      threatModel.position.copy(th.pos);
      if (th.vel.lengthSq() > 1e-4) {
        threatModel.lookAt(toWorldPos(th.pos.clone().add(th.vel)));
      }
      if (activeThreatLine) {
        let count = 0;
        for (let i = 0; i < tr.threatTrajectory.length; i++) {
          if (tr.threatTrajectory[i].tS <= t) count = i + 1;
          else break;
        }
        activeThreatLine.geometry.setDrawRange(0, count);
      }

      let clear = true;
      for (const scan of tr.radarLosTruth || []) {
        if (scan.sampleS <= t) clear = scan.losClear;
        else break;
      }
      losLine.visible = true;
      const losPosAttr = losLine.geometry.getAttribute('position');
      if (losPosAttr && losPosAttr.count >= 2) {
        losPosAttr.setXYZ(0, radarPos.x, radarPos.y, radarPos.z);
        losPosAttr.setXYZ(1, th.pos.x, th.pos.y, th.pos.z);
        losPosAttr.needsUpdate = true;
      }
      losLine.material.color.setHex(clear ? 0x58d5ff : 0xff3b5c);

      if (followMode === 'threat') {
        const wt = toWorldPos(th.pos);
        controls.target.lerp(wt, 0.14);
      }
    } else {
      threatModel.visible = false;
      losLine.visible = false;
      if (activeThreatLine) activeThreatLine.geometry.setDrawRange(0, threatLineCoords.length);
    }

    // Interceptor position, orientation & progressive trail (own-force telemetry)
    const ic = ownIntTraj.length ? interpTrajectory(ownIntTraj, t) : null;
    if (ic && !ic.ended && t <= intT) {
      interceptorModel.visible = true;
      interceptorModel.position.copy(ic.pos);
      if (ic.vel.lengthSq() > 1e-4) {
        interceptorModel.lookAt(toWorldPos(ic.pos.clone().add(ic.vel)));
      }
      if (activeIntLine) {
        let count = 0;
        for (let i = 0; i < ownIntTraj.length; i++) {
          if (ownIntTraj[i].tS <= t) count = i + 1;
          else break;
        }
        activeIntLine.geometry.setDrawRange(0, count);
      }
    } else {
      interceptorModel.visible = false;
      if (activeIntLine) {
        const finished = t > intT || Boolean(ic?.ended);
        activeIntLine.geometry.setDrawRange(0, finished ? intLineCoords.length : 0);
      }
    }

    // Burst flash + shockwave ring (Debrief only)
    if (tr?.intercept?.intercepted && t >= intT && t <= intT + 2.8) {
      const age = (t - intT) / 2.8;
      burstMesh.visible = true;
      burstMesh.scale.setScalar(0.35 + age * 2.5);
      burstMesh.material.opacity = (1 - age) * 0.78;
      shockRingMesh.visible = true;
      shockRingMesh.scale.setScalar(0.5 + age * 6.5);
      shockRingMesh.material.opacity = (1 - age) * 0.65;
    } else {
      burstMesh.visible = false;
      shockRingMesh.visible = false;
    }

    // Delivered observations & observation-only track head
    for (const item of obsDotObjects) item.mesh.visible = item.deliverS <= t;
    let latestTrack = null;
    for (const tk of obs.tracks) {
      if (tk.tS <= t) latestTrack = tk;
      else break;
    }
    if (latestTrack && t <= intT + 1.0) {
      trackHeadMesh.visible = true;
      trackHeadMesh.position.copy(enuToThree(latestTrack.estimatedEnu));
    } else {
      trackHeadMesh.visible = false;
    }

    // Animated shrapnel fragments, progressive trails & ground impacts (Debrief only)
    if (tr?.intercept?.intercepted && t >= intT) {
      const tRel = t - intT;
      for (const fm of fragMeshes) {
        const res = interpTrailPoint(fm.points, tRel);
        if (res) {
          fm.line.geometry.setDrawRange(0, res.reachedIndex + 2);
          if (!res.impacted) {
            fm.mesh.visible = true;
            fm.mesh.position.copy(res.pos);
          } else {
            fm.mesh.visible = false;
          }
        } else {
          fm.line.geometry.setDrawRange(0, 0);
          fm.mesh.visible = false;
        }
      }
      for (const im of impactMeshes) im.mesh.visible = t >= im.impactAtS;
      const barrierToggle = document.getElementById('tog-road-barriers');
      layerGroups.roadBarriers.visible = (barrierToggle ? barrierToggle.checked : true) && t >= firstRoadBarrierS;
    } else {
      for (const fm of fragMeshes) {
        fm.mesh.visible = false;
        fm.line.geometry.setDrawRange(0, 0);
      }
      for (const im of impactMeshes) im.mesh.visible = false;
      layerGroups.roadBarriers.visible = false;
    }

    // Smoothly slew launcher azimuth toward active threat during engagement
    if (launcherAssetRef && threatModel?.visible) {
      const dx = threatModel.position.x - launcherPosRef.x;
      const dz = threatModel.position.z - launcherPosRef.z;
      launcherAssetRef.rotation.y = Math.atan2(dx, dz);
    }
    // Update normal-blended volumetric smoke, dust shockwaves & ground scorch decals
    smokeSystem.updateAtSimTime(t);
    dustSystem.updateAtSimTime(t);
    scorchSystem.updateAtSimTime(t);
    setWindDirection(surfaceWindVec);

    // Update Lattice-style 3D tactical callout pins
    callouts.setPin('radar', { label: 'RADAR', color: '#58d5ff', worldPos: toWorldPos(radarPos).add(new THREE.Vector3(0, 26, 0)), active: true });
    callouts.setPin('launcher', { label: 'LAUNCHER', color: '#69f0ae', worldPos: toWorldPos(launcherPosRef).add(new THREE.Vector3(0, 26, 0)), active: true });
    if (threatModel?.visible) {
      const altM = Math.max(0, threatModel.position.y - terrainMinY).toFixed(0);
      callouts.setPin('threat', { label: 'THREAT', sub: `ALT ${altM}m`, color: '#ff5c72', worldPos: toWorldPos(threatModel.position).add(new THREE.Vector3(0, 18, 0)), active: true });
    } else {
      callouts.setPin('threat', { label: 'THREAT', active: false });
    }
    if (interceptorModel?.visible) {
      const iAlt = Math.max(0, interceptorModel.position.y - terrainMinY).toFixed(0);
      callouts.setPin('interceptor', { label: 'INTERCEPTOR', sub: `ALT ${iAlt}m`, color: '#69f0ae', worldPos: toWorldPos(interceptorModel.position).add(new THREE.Vector3(0, 16, 0)), active: true });
    } else {
      callouts.setPin('interceptor', { label: 'INTERCEPTOR', active: false });
    }
    if (tr?.intercept?.intercepted && tr.intercept.interceptEnu && t >= intT - 0.5) {
      const ipW = toWorldPos(enuToThree(tr.intercept.interceptEnu));
      callouts.setPin('intercept', { label: 'INTERCEPT', sub: `t=${intT.toFixed(1)}s`, color: '#ffca63', worldPos: ipW.add(new THREE.Vector3(0, 24, 0)), active: true });
    } else {
      callouts.setPin('intercept', { label: 'INTERCEPT', active: false });
    }

    let phase = tr ? 'Threat Approaching' : 'Monitoring Airspace (Observation Only)';
    if (tr?.intercept?.intercepted && t >= intT) phase = 'Post-Intercept Shrapnel Drift & Impact';
    else if (ic && t <= intT) phase = 'Interceptor Pursuing Track';
    else if (latestTrack) phase = `Radar Tracking (${latestTrack.updateCount} obs)`;

    document.getElementById('live-status').textContent = `t = ${t.toFixed(1)}s · ${phase}`;
    document.getElementById('time-readout').textContent = `${t.toFixed(1)}s / ${maxTime.toFixed(1)}s`;
    document.getElementById('time-slider').value = t.toFixed(1);
  }

  // ── Camera Presets (smoothly eased!) ──
  function setCamOverview(smooth = true) {
    const off = new THREE.Vector3(sceneSize * 0.44, sceneSize * 0.46, sceneSize * 0.54);
    if (smooth) animateCameraTo(sceneCenter, off);
    else {
      followMode = null;
      const wt = toWorldPos(sceneCenter);
      camera.position.copy(wt).add(off);
      controls.target.copy(wt);
      controls.update();
    }
  }
  function setCamIntercept() {
    const tr = currentRun?.truth;
    const focus = tr?.intercept?.intercepted ? enuToThree(tr.intercept.interceptEnu) : sceneCenter;
    animateCameraTo(focus, new THREE.Vector3(950, 820, 1050));
  }
  function setCamRadar() {
    animateCameraTo(radarPos, new THREE.Vector3(650, 480, 720));
  }
  function setCamImpact() {
    const fp = currentRun?.truth?.shrapnel?.footprint;
    const focus = fp ? enuToThree(fp.centroidEnu) : sceneCenter;
    animateCameraTo(focus, new THREE.Vector3(550, 780, 620));
  }
  function setCamTopDown() {
    animateCameraTo(sceneCenter, new THREE.Vector3(0, sceneSize * 0.92, 60));
  }
  function toggleFollowThreat() {
    followMode = followMode === 'threat' ? null : 'threat';
    document.getElementById('cam-follow').classList.toggle('active', followMode === 'threat');
  }

  // ── Bind UI Controls ──
  document.getElementById('cam-overview').onclick = () => setCamOverview(true);
  document.getElementById('cam-intercept').onclick = setCamIntercept;
  document.getElementById('cam-radar').onclick = setCamRadar;
  document.getElementById('cam-follow').onclick = toggleFollowThreat;
  document.getElementById('cam-impact').onclick = setCamImpact;
  document.getElementById('cam-topdown').onclick = setCamTopDown;

  const playBtn = document.getElementById('btn-play');
  function setPlaying(next) {
    playing = next;
    playBtn.textContent = playing ? 'Pause' : 'Play';
    playBtn.classList.toggle('active', playing);
  }
  playBtn.onclick = () => setPlaying(!playing);
  document.getElementById('btn-reset').onclick = () => { simTime = 0; updateAtTime(0); };
  document.getElementById('btn-step-back').onclick = () => {
    setPlaying(false);
    simTime = Math.max(0, simTime - 0.2);
    updateAtTime(simTime);
  };
  document.getElementById('btn-step-fwd').onclick = () => {
    setPlaying(false);
    simTime = Math.min(maxTime, simTime + 0.2);
    updateAtTime(simTime);
  };
  document.getElementById('speed-select').onchange = (e) => { speed = parseFloat(e.target.value); };
  document.getElementById('time-slider').oninput = (e) => {
    setPlaying(false);
    simTime = parseFloat(e.target.value);
    updateAtTime(simTime);
  };
  document.getElementById('zscale-slider').oninput = (e) => applyZScale(parseFloat(e.target.value));

  // Panel tabs & collapse toggles
  const tabTel = document.getElementById('tab-telemetry');
  const tabWi = document.getElementById('tab-whatif');
  const paneTel = document.getElementById('pane-telemetry');
  const paneWi = document.getElementById('pane-whatif');
  tabTel.onclick = () => { tabTel.classList.add('active'); tabWi.classList.remove('active'); paneTel.style.display = 'block'; paneWi.style.display = 'none'; };
  tabWi.onclick = () => { tabWi.classList.add('active'); tabTel.classList.remove('active'); paneWi.style.display = 'block'; paneTel.style.display = 'none'; };

  document.getElementById('collapse-left').onclick = (e) => {
    const p = document.getElementById('top-left');
    p.classList.toggle('collapsed');
    e.currentTarget.textContent = p.classList.contains('collapsed') ? '+' : '−';
  };
  document.getElementById('collapse-right').onclick = (e) => {
    const p = document.getElementById('top-right');
    p.classList.toggle('collapsed');
    e.currentTarget.textContent = p.classList.contains('collapsed') ? '+' : '−';
  };
  const toggleHud = () => document.body.classList.toggle('hud-hidden');
  document.getElementById('btn-hide-hud').onclick = toggleHud;
  document.getElementById('hud-restore-pill').onclick = toggleHud;

  // Layer toggles
  const toggleMap = {
    'tog-imagery': layerGroups.imagery,
    'tog-buildings': layerGroups.buildings,
    'tog-roads': layerGroups.roads,
    'tog-coverage': layerGroups.coverage,
    'tog-wind': layerGroups.wind,
    'tog-optimizer': layerGroups.optimizer,
    'tog-ghost-compare': layerGroups.ghostCompare,
    'tog-guides': layerGroups.guides,
    'tog-truth': layerGroups.truth,
    'tog-obs': layerGroups.obs,
    'tog-shrapnel': layerGroups.shrapnel,
    'tog-road-barriers': layerGroups.roadBarriers,
  };
  for (const [id, grp] of Object.entries(toggleMap)) {
    const el = document.getElementById(id);
    if (el) el.onchange = () => { grp.visible = el.checked; };
  }
  const togGlb = document.getElementById('tog-glb-assets');
  if (togGlb) togGlb.onchange = () => simAssets.setUseGlb(togGlb.checked);
  const togMetric = document.getElementById('tog-metric-scale');
  if (togMetric) togMetric.onchange = () => simAssets.setScaleMode(togMetric.checked ? 'metric' : 'tactical');
  const togGtao = document.getElementById('tog-gtao');
  if (togGtao) togGtao.onchange = () => composer.setAoEnabled(togGtao.checked);
  const togBloom = document.getElementById('tog-bloom');
  if (togBloom) togBloom.onchange = () => composer.setEnabled(togBloom.checked);

  // What-If Threat Kind auto-defaults & wind presets
  document.getElementById('wi-kind').onchange = (e) => {
    const k = e.target.value;
    if (k === 'one_way_uav') {
      document.getElementById('wi-speed').value = 68;
      document.getElementById('wi-int-speed').value = 295;
    } else if (k === 'cruise_missile') {
      document.getElementById('wi-speed').value = 230;
      document.getElementById('wi-int-speed').value = 380;
    } else if (k === 'ballistic_missile') {
      document.getElementById('wi-speed').value = 340;
      document.getElementById('wi-apogee').value = 1500;
      document.getElementById('wi-int-speed').value = 500;
    }
  };
  document.querySelectorAll('[data-wind-preset]').forEach((btn) => {
    btn.onclick = () => {
      const p = btn.dataset.windPreset;
      if (p === 'era5') { document.getElementById('wi-wind-scale').value = 1; document.getElementById('wi-wind-e').value = 0; document.getElementById('wi-wind-n').value = 0; }
      else if (p === 'shamal') { document.getElementById('wi-wind-scale').value = 1; document.getElementById('wi-wind-e').value = 14; document.getElementById('wi-wind-n').value = -5; }
      else if (p === 'gale') { document.getElementById('wi-wind-scale').value = 1; document.getElementById('wi-wind-e').value = 22; document.getElementById('wi-wind-n').value = 0; }
      else if (p === 'calm') { document.getElementById('wi-wind-scale').value = 0; document.getElementById('wi-wind-e').value = 0; document.getElementById('wi-wind-n').value = 0; }
    };
  });
  document.getElementById('wi-rand-seed').onclick = () => {
    document.getElementById('wi-seed').value = Math.floor(Math.random() * 90000000) + 10000000;
  };

  // Live What-If Re-Run In Place!
  document.getElementById('btn-whatif-run').onclick = async () => {
    if (!replay?.sourceDraft || !endpoints.serviceMode) return;
    const wiStatus = document.getElementById('whatif-status');
    const runBtn = document.getElementById('btn-whatif-run');
    runBtn.disabled = true;
    wiStatus.textContent = 'Submitting What-If scenario…';
    try {
      const base = structuredClone(replay.sourceDraft);
      base.seed = Number(document.getElementById('wi-seed').value) || 20261125;
      base.mode = 'compare';
      base.threat = {
        ...(base.threat || {}),
        kind: document.getElementById('wi-kind').value,
        speedMps: Number(document.getElementById('wi-speed').value) || 68,
        ballisticApogeeM: Number(document.getElementById('wi-apogee').value) || 1400,
      };
      base.launcher = {
        ...(base.launcher || {}),
        speedMps: Number(document.getElementById('wi-int-speed').value) || 295,
      };
      base.shrapnel = {
        ...(base.shrapnel || {}),
        fragmentCount: Number(document.getElementById('wi-frags').value) || 220,
      };
      base.atmosphere = {
        windScale: Number(document.getElementById('wi-wind-scale').value) || 0,
        windAddEnuMps: [
          Number(document.getElementById('wi-wind-e').value) || 0,
          Number(document.getElementById('wi-wind-n').value) || 0,
          0,
        ],
      };

      const res = await apiFetch('/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(base),
      });
      const created = await res.json();
      if (!res.ok) throw new Error(created.error || `HTTP ${res.status}`);

      wiStatus.textContent = `Simulating ${created.jobId.slice(-6)}…`;
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set('run', created.jobId);
      window.history.pushState({}, '', nextUrl.toString());

      const nextEp = await resolveDataEndpoints(created.jobId);
      if (nextEp) {
        await loadRunBundle(nextEp, true);
        hideLoading();
        wiStatus.textContent = `Loaded ${created.jobId.slice(-6)}!`;
        tabTel.click();
      }
    } catch (err) {
      wiStatus.textContent = `Error: ${err.message}`;
    } finally {
      runBtn.disabled = false;
    }
  };

  const btnViewOp = document.getElementById('btn-view-operator');
  const btnViewDeb = document.getElementById('btn-view-debrief');
  if (btnViewOp) {
    btnViewOp.onclick = async () => {
      if (!endpoints || activeViewScope === 'operator') return;
      activeViewScope = 'operator';
      const u = new URL(window.location.href);
      u.searchParams.set('view', 'operator');
      window.history.replaceState({}, '', u.toString());
      await loadRunBundle(endpoints, true);
    };
  }
  if (btnViewDeb) {
    btnViewDeb.onclick = async () => {
      if (!endpoints || activeViewScope === 'debrief') return;
      activeViewScope = 'debrief';
      const u = new URL(window.location.href);
      u.searchParams.set('view', 'debrief');
      window.history.replaceState({}, '', u.toString());
      await loadRunBundle(endpoints, true);
    };
  }

  // Keyboard shortcuts & smooth WASD/QE free-fly
  window.addEventListener('keydown', (e) => {
    const tag = e.target?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    const k = e.key.toLowerCase();
    if (freeFly.handleKeyDown(k)) return;
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!playing); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); setPlaying(false); simTime = Math.max(0, simTime - (e.shiftKey ? 2.0 : 0.5)); updateAtTime(simTime); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); setPlaying(false); simTime = Math.min(maxTime, simTime + (e.shiftKey ? 2.0 : 0.5)); updateAtTime(simTime); }
    else if (k === 'r') { simTime = 0; updateAtTime(0); }
    else if (k === 'h') { toggleHud(); }
    else if (k === 'c') { const el = document.getElementById('tog-ghost-compare'); el.checked = !el.checked; layerGroups.ghostCompare.visible = el.checked; }
    else if (k === '1') setCamOverview(true);
    else if (k === '2') setCamIntercept();
    else if (k === '3') setCamRadar();
    else if (k === '4') toggleFollowThreat();
    else if (k === '5') setCamImpact();
    else if (k === '6') setCamTopDown();
  });
  window.addEventListener('keyup', (e) => freeFly.handleKeyUp(e.key));

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);
  });

  document.querySelectorAll('#bottom-bar button[data-sky-preset]').forEach((b) => {
    b.onclick = () => {
      const preset = b.dataset.skyPreset || 'day';
      document.querySelectorAll('#bottom-bar button[data-sky-preset]').forEach((x) => x.classList.toggle('active', x === b));
      const applied = setSkyPreset(preset);
      const nf = applied?.nightFactor ?? 0;
      buildingsHandle?.setNightFactor?.(nf);
      urbanPropsHandle?.setNightFactor?.(nf);
      trafficFlowHandle?.setNightFactor?.(nf);
    };
  });

  document.querySelectorAll('#bottom-bar button[data-bld-mode]').forEach((b) => {
    b.onclick = () => {
      buildingColorMode = Number(b.dataset.bldMode) || 0;
      document.querySelectorAll('#bottom-bar button[data-bld-mode]').forEach((x) => x.classList.toggle('active', x === b));
      buildingsHandle?.setColorMode(buildingColorMode);
    };
  });

  document.querySelectorAll('#bottom-bar button[data-quality]').forEach((b) => {
    b.onclick = () => {
      const q = b.dataset.quality || 'high';
      document.querySelectorAll('#bottom-bar button[data-quality]').forEach((x) => x.classList.toggle('active', x === b));
      setQualityPreset(q, composer);
    };
  });

  const togCallouts = document.getElementById('tog-callouts');
  if (togCallouts) {
    togCallouts.onchange = () => callouts.setVisible(togCallouts.checked);
  }
  const togAutoSlow = document.getElementById('tog-autoslow');

  // Initial bundle load
  await loadRunBundle(endpoints, false);
  hideLoading();

  // Main render loop
  let lastFrame = performance.now();
  function animate(now) {
    requestAnimationFrame(animate);
    const dtWall = Math.min(0.1, (now - lastFrame) / 1000);
    lastFrame = now;

    const wallSec = now * 0.001;
    if (radarRotor) radarRotor.rotation.y += dtWall * 1.9;
    if (radarArticulatedDish) radarArticulatedDish.rotation.y += dtWall * 1.9;
    if (coastalWater) coastalWater.update(wallSec);
    if (windStreamlines) windStreamlines.update(wallSec);
    if (trafficFlowHandle) trafficFlowHandle.update(wallSec);
    simAssets.updateVehicleFx(wallSec);
    tiles3dController.update(camera, renderer);

    camAnim.step(dtWall);
    freeFly.step(dtWall);

    if (playing && currentRun) {
      let effSpeed = speed;
      const intAt = currentRun?.truth?.intercept?.intercepted ? Number(currentRun.truth.intercept.interceptTimeS) : null;
      if (togAutoSlow?.checked && intAt != null && Math.abs(simTime - intAt) <= 1.5) {
        effSpeed = Math.min(speed, 0.25);
      }
      simTime += dtWall * effSpeed;
      if (simTime > maxTime) simTime = 0;
      updateAtTime(simTime);
    }
    controls.update();
    callouts.update(camera);
    composer.render();
  }
  requestAnimationFrame(animate);
}

init().catch((err) => {
  setLoading('Simulation Viewer Unavailable', err.message, 'Ensure the local EMAD simulation service is running (task dev or task dev:sim).');
  document.getElementById('status-line').textContent = `Viewer error: ${err.message}`;
  console.error(err);
});
