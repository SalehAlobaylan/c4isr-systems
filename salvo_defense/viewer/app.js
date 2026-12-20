import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { SimAssetRegistry } from '../shared/sim-asset-loader.js';
import { mountBuildingsLayer } from '../shared/building-renderer.js';
import {
  createActiveZoneMinimap,
  createHeroParcelTwin,
  createSensorFrustum,
} from '../shared/frustum-drape.js';
import {
  attachFreeFlyControls,
  buildCoastalWater,
  createSimRendererScene,
  createTacticalComposer,
  disposeGroup,
  drapeImageryOnTerrain,
  enuToThree,
  loadTerrainObject,
} from '../shared/scene-core.js';
import {
  createCanvasRecorder,
  createConformedRoadMesh,
  createSmokePlumeSystem,
  createTrafficFlowLayer,
  createUrbanPropsLayer,
} from '../shared/tactical-fx.js';
import { createTiles3DController } from '../shared/tiles3d-bridge.js';

const API_BASE = (() => {
  const p = window.location.pathname;
  if (p.startsWith('/sim-viewers/salvo')) return '/api/v1/sim-platform/salvo';
  if (p.startsWith('/viewer/salvo')) return '/api/salvo';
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

const salvoAssets = new SimAssetRegistry({ apiBase: API_BASE, getHeaders: apiHeaders });

const THREAT_COLORS = {
  ballistic_missile: 0xff3b5c,
  cruise_missile: 0xfb923c,
  one_way_uav: 0xf472b6,
  decoy: 0xfde047,
};

const TIER_COLORS = {
  tier1_sam: 0x38bdf8,
  tier2_shorad: 0x34d399,
  tier3_point_defense: 0xfbbf24,
};

const POLICY_LABELS = {
  greedy_earliest: 'Greedy Baseline',
  combinatorial_wta: 'Combinatorial WTA',
  ai_policy: 'AI RL Policy',
};

function interpSampleList(samples, t) {
  if (!samples || samples.length === 0) return null;
  if (t < samples[0][0] || t > samples[samples.length - 1][0]) return null;
  let lo = 0, hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid][0] <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo], b = samples[hi];
  const f = b[0] > a[0] ? Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0]))) : 0;
  const p = new THREE.Vector3(
    a[1] + f * (b[1] - a[1]),
    a[3] + f * (b[3] - a[3]),
    -(a[2] + f * (b[2] - a[2]))
  );
  const nxt = new THREE.Vector3(
    p.x + (b[1] - a[1]),
    p.y + (b[3] - a[3]),
    p.z - (b[2] - a[2])
  );
  return { pos: p, next: nxt };
}

async function resolveEndpoint(stageEl) {
  const params = new URLSearchParams(window.location.search);
  const mapOrigin = params.get('mapOrigin');
  if (mapOrigin) document.getElementById('back-to-map').href = `${mapOrigin.replace(/\/$/, '')}/map`;
  else if (window.location.pathname.startsWith('/sim-viewers/')) document.getElementById('back-to-map').href = '/map';
  const runParam = params.get('run');

  const runsRes = await apiFetch('/runs', { cache: 'no-store' });
  const runs = runsRes.ok ? ((await runsRes.json()).runs || []) : [];
  let jobId = runParam;
  if (!jobId) {
    const done = runs.find((r) => r.status === 'completed');
    if (done) {
      jobId = done.jobId;
    } else {
      stageEl.textContent = 'No completed salvo yet — launching default layered defense salvo…';
      const envs = ((await (await apiFetch('/environments', { cache: 'no-store' })).json()).environments || []);
      if (!envs.length) throw new Error('No verified environments found.');
      const cr = await apiFetch('/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(envs[0].defaults),
      });
      const created = await cr.json();
      jobId = created.jobId;
    }
  }

  let job = null;
  for (let i = 0; i < 360; i++) {
    const res = await apiFetch(`/runs/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
    if (res.status === 404) {
      stageEl.textContent = 'Waiting for salvo run registration…';
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    if (!res.ok) throw new Error(`Salvo job HTTP ${res.status}`);
    job = await res.json();
    if (job.status === 'completed') break;
    if (job.status === 'failed' || job.status === 'interrupted' || job.status === 'cancelled') throw new Error(job.error || job.stage || 'Salvo failed.');
    stageEl.textContent = job.stage || 'Running salvo simulation…';
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!job || job.status !== 'completed') throw new Error('Timed out waiting for salvo run.');
  const freshRuns = ((await (await apiFetch('/runs', { cache: 'no-store' })).json()).runs || runs);
  return {
    jobId,
    runs: freshRuns,
    hasGlb: Boolean(job.hasGlb),
    hasImagery: Boolean(job.hasImagery),
    replayUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/replay.json`,
    glbUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/terrain.glb`,
    imageryUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/imagery.json`,
    buildingsUrl: `${API_BASE}/runs/${encodeURIComponent(jobId)}/buildings.bin`,
  };
}

async function main() {
  const overlayEl = document.getElementById('loading-overlay');
  const stageEl = document.getElementById('loading-stage');
  const statusEl = document.getElementById('status-line');
  const container = document.getElementById('viewport');

  const { renderer, scene, camera, controls, fitSunShadow, setSkyPreset, getSkyPreset, setQualityPreset } = createSimRendererScene(container, {
    skyPreset: 'day',
    far: 95000,
    maxPixelRatio: 1.5,
  });
  const composer = createTacticalComposer(renderer, scene, camera, { enabled: false, aoEnabled: true });
  createCanvasRecorder(renderer.domElement, document.getElementById('btn-rec-clip'));
  let coastalWater = null;
  let urbanPropsHandle = null;
  let trafficFlowHandle = null;
  let latestOriginLonLatH = null;
  let latestTilesDefaultUrl = null;
  const hazardSmoke = createSmokePlumeSystem();

  const groups = {
    terrain: new THREE.Group(),
    tiles3d: new THREE.Group(),
    imagery: new THREE.Group(),
    buildings: new THREE.Group(),
    roads: new THREE.Group(),
    sites: new THREE.Group(),
    rings: new THREE.Group(),
    hazards: new THREE.Group(),
    civil: new THREE.Group(),
    truth: new THREE.Group(),
    obs: new THREE.Group(),
    debris: new THREE.Group(),
    roadBarriers: new THREE.Group(),
  };
  Object.values(groups).forEach((g) => scene.add(g));

  const tiles3dController = createTiles3DController({
    checkboxEl: document.getElementById('tog-tiles3d'),
    configBtnEl: document.getElementById('btn-tiles3d-cfg'),
    statusEl: document.getElementById('tiles3d-status'),
    camera,
    renderer,
    tilesGroup: groups.tiles3d,
    getOrigin: () => latestOriginLonLatH,
    getDefaultUrl: () => latestTilesDefaultUrl,
    getHeaders: () => apiHeaders(),
    onActiveChange: (active) => {
      const bChk = document.getElementById('tog-buildings');
      const iChk = document.getElementById('tog-imagery');
      groups.buildings.visible = !active && (bChk ? bChk.checked : true);
      groups.imagery.visible = !active && (iChk ? iChk.checked : true);
    },
  });
  groups.hazards.add(hazardSmoke.group);
  let lastHazardSig = '';
  function renderWorldHazards(hazardsList) {
    const list = Array.isArray(hazardsList) ? hazardsList : [];
    const sig = list.map((h) => `${h.id}:${h.radiusM}:${h.kind}`).join('|');
    if (sig === lastHazardSig && groups.hazards.children.length > 1) return;
    lastHazardSig = sig;
    groups.hazards.remove(hazardSmoke.group);
    disposeGroup(groups.hazards);
    hazardSmoke.clear();
    groups.hazards.add(hazardSmoke.group);
    for (const hz of list) {
      if (!hz.centerEnu) continue;
      const hp = enuToThree(hz.centerEnu);
      const r = Math.max(80, Number(hz.radiusM || 450));
      if (hz.kind === 'thermal_smoke_plume') {
        hazardSmoke.addEmitter({
          origin: new THREE.Vector3(hp.x, hp.y + 8, hp.z),
          windVec: new THREE.Vector3(7.5, 0, -2.5),
          startTimeS: 0,
          puffCount: 14,
          lifetimeS: 10.5,
          baseScale: Math.min(85, r * 0.22),
          maxScale: Math.min(260, r * 0.65),
          riseSpeed: 18,
          colorHex: 0x4b4744,
          maxOpacity: 0.44,
        });
        const ring = makeCircle(r * 0.55, 0xd97706, 9);
        ring.position.copy(hp);
        groups.hazards.add(ring);
      } else {
        const col = hz.kind === 'flood_closure' ? 0x0ea5e9 : 0xe11d48;
        const ring = makeCircle(r, col, 10);
        ring.position.copy(hp);
        groups.hazards.add(ring);
        const disc = new THREE.Mesh(
          new THREE.CircleGeometry(r, 36),
          new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false })
        );
        disc.userData.skipGtao = true;
        disc.rotation.x = -Math.PI / 2;
        disc.position.set(hp.x, hp.y + 7, hp.z);
        groups.hazards.add(disc);
      }
    }
  }

  let replay = null;
  let loadedManifest = null;
  let buildingsHandle = null;
  let buildingColorMode = 0;
  let activePolicy = 'combinatorial_wta';
  let sceneCenter = new THREE.Vector3();
  let sceneSize = 6000;
  let simTime = 0;
  let maxTime = 115;
  let playing = true;
  let playSpeed = 1.0;

  let threatActors = [];
  let intActors = [];
  let burstActors = [];
  let debrisActors = [];
  let firstRoadBarrierS = Infinity;
  let lastMagRenderKey = '';
  let lastTrackRenderKey = '';
  let civilActors = [];
  let obsDotPool = [];
  const freeFly = attachFreeFlyControls(camera, controls, {
    minSpeed: 450,
    distFactor: 0.45,
    verticalScale: 1.0,
  });

  async function loadEnvGeometry(rep, ep) {
    const sha = rep.environment.manifestSha256;
    if (loadedManifest === sha) return;
    loadedManifest = sha;
    coastalWater = null;
    if (buildingsHandle) {
      buildingsHandle.dispose();
      buildingsHandle = null;
    }
    disposeGroup(groups.terrain);
    disposeGroup(groups.imagery);
    disposeGroup(groups.buildings);
    disposeGroup(groups.roads);

    const loadedTerrain = await loadTerrainObject({
      hasGlb: ep.hasGlb,
      glbUrl: ep.glbUrl,
      loadGlbAuth,
      fallbackTerrainGrid: rep.viewerContext.fallbackTerrainGrid,
      terrainGroup: groups.terrain,
    });
    const terrainObj = loadedTerrain.terrainObject;
    const box = loadedTerrain.box;
    sceneCenter = loadedTerrain.sceneCenter;
    sceneSize = Math.max(2000, loadedTerrain.sceneSize);
    fitSunShadow(box);

    if (
      (rep.environment?.enrichment?.gebco?.seaFraction ?? 0) > 0 ||
      rep.environment?.biome === 'industrial_coast' ||
      rep.viewerContext?.hasCoastalSea ||
      box.min.y < -0.5
    ) {
      coastalWater = buildCoastalWater(rep.viewerContext?.boundsEnu, -0.3);
      if (coastalWater) groups.terrain.add(coastalWater.mesh);
    }

    if (ep.hasImagery && terrainObj) {
      try {
        const rawImg = await (await fetch(ep.imageryUrl, { headers: apiHeaders() })).json();
        const img = rawImg.data || rawImg;
        await drapeImageryOnTerrain(terrainObj, img, rep.viewerContext.origin, groups.imagery, renderer);
      } catch {
        /* ignore imagery errors */
      }
    }

    buildingsHandle = await mountBuildingsLayer({
      buildingsUrl: ep.buildingsUrl,
      headers: apiHeaders(),
      fallbackBuildings: rep.viewerContext.buildings || [],
      targetGroup: groups.buildings,
      options: { opacity: 1.0, colorMode: buildingColorMode, nightFactor: getSkyPreset().nightFactor },
    });

    latestOriginLonLatH = rep.viewerContext?.origin || null;
    latestTilesDefaultUrl = ep.jobId ? `${API_BASE}/runs/${encodeURIComponent(ep.jobId)}/tiles3d/tileset.json` : null;
    await tiles3dController.refreshForRun();

    const roadsList = rep.viewerContext.roads || [];
    const roadMesh = createConformedRoadMesh(roadsList, { widthM: 5.8, yLift: 0.6 });
    if (roadMesh) groups.roads.add(roadMesh);
    urbanPropsHandle = createUrbanPropsLayer(roadsList, { maxPalms: 700, maxPoles: 550 });
    if (urbanPropsHandle) {
      urbanPropsHandle.setNightFactor(getSkyPreset().nightFactor);
      groups.roads.add(urbanPropsHandle.group);
    }
    trafficFlowHandle = createTrafficFlowLayer(roadsList, { maxVehicles: 120 });
    if (trafficFlowHandle) {
      trafficFlowHandle.setNightFactor(getSkyPreset().nightFactor);
      groups.roads.add(trafficFlowHandle.group);
    }
  }

  function makeCircle(radiusM, colorHex, yOffset = 10) {
    const pts = [];
    for (let i = 0; i <= 64; i++) {
      const a = (i / 64) * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a) * radiusM, yOffset, Math.sin(a) * radiusM));
    }
    return new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.6 }));
  }

  function buildCivilActor(ct) {
    const grp = new THREE.Group();
    const isAir = ct.kind !== 'commercial_vessel';
    const procHull = new THREE.Group();
    const body = new THREE.Mesh(
      isAir ? new THREE.ConeGeometry(28, 100, 6) : new THREE.BoxGeometry(32, 18, 86),
      new THREE.MeshStandardMaterial({
        color: isAir ? 0xe0f2fe : 0x5eead4,
        emissive: isAir ? 0x0284c7 : 0x0f766e,
        emissiveIntensity: 0.5,
      })
    );
    if (isAir) body.rotation.x = Math.PI / 2;
    procHull.add(body);
    if (isAir) {
      const wing = new THREE.Mesh(new THREE.BoxGeometry(120, 4, 24), new THREE.MeshStandardMaterial({ color: 0xbae6fd }));
      procHull.add(wing);
    }
    const civilMesh = salvoAssets.instantiate(isAir ? 'civilian_airliner' : 'commercial_vessel', {
      fallbackNode: procHull,
      accentColor: isAir ? 0x38bdf8 : 0x5eead4,
    });
    grp.add(civilMesh);
    const sRad = ct.safety_radius_m || ct.safetyRadiusM || (isAir ? 1500 : 400);
    const sHalfH = ct.safety_half_height_m || ct.safetyHalfHeightM || (isAir ? 450 : 120);
    const cyl = new THREE.Mesh(
      new THREE.CylinderGeometry(sRad, sRad, sHalfH * 2, 32, 1, true),
      new THREE.MeshBasicMaterial({ color: isAir ? 0x38bdf8 : 0x14b8a6, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false })
    );
    grp.add(cyl);
    const gapHalo = new THREE.Mesh(
      new THREE.RingGeometry(0.84, 1.0, 40),
      new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.65, side: THREE.DoubleSide, depthWrite: false })
    );
    gapHalo.rotation.x = -Math.PI / 2;
    gapHalo.visible = false;
    grp.add(gapHalo);
    groups.civil.add(grp);
    return { track: ct, group: grp, gapHalo, hasPos: false };
  }

  function buildPolicyScene(polName) {
    activePolicy = polName;
    const run = replay.runs[polName];
    if (!run) return;
    const ev = run.evaluation;

    disposeGroup(groups.sites);
    disposeGroup(groups.rings);
    disposeGroup(groups.civil);
    disposeGroup(groups.truth);
    disposeGroup(groups.obs);
    disposeGroup(groups.debris);
    disposeGroup(groups.roadBarriers);
    threatActors = [];
    intActors = [];
    burstActors = [];
    debrisActors = [];
    firstRoadBarrierS = Infinity;
    lastMagRenderKey = '';
    lastTrackRenderKey = '';
    civilActors = [];
    obsDotPool = [];
    liveIntPool = [];

    // Assets
    for (const a of replay.assets || []) {
      const p = enuToThree(a.enu);
      const hub = createHeroParcelTwin(a, { accentColor: 0xf472b6, scale: 1.35 });
      hub.position.copy(p);
      groups.sites.add(hub);
      const ring = makeCircle(a.radiusM, 0xf472b6, 12);
      ring.position.copy(p);
      groups.rings.add(ring);
    }

    // Sensors
    for (const s of replay.sensors || []) {
      const p = enuToThree(s.enu);
      const col = s.type === 'eo_ir' ? 0xfbbf24 : s.type === 'acoustic' ? 0xc084fc : 0x38bdf8;
      const role = s.type === 'eo_ir' ? 'eo_ir' : s.type === 'acoustic' ? 'acoustic' : 'radar';
      const fallback = new THREE.Mesh(new THREE.OctahedronGeometry(22, 0), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.4 }));
      const m = salvoAssets.instantiate(role, { fallbackNode: fallback, accentColor: col });
      m.position.copy(p);
      groups.sites.add(m);
      if (s.type === 'eo_ir') {
        const siteUp = Number.isFinite(Number(s.siteUpM)) ? Number(s.siteUpM) : Math.max(0, Number(s.enu?.[2] || 0) - Number(s.mastAglM || 0));
        groups.sites.add(createSensorFrustum({
          id: s.id,
          enu: [s.enu[0], s.enu[1], siteUp],
          mastHeightM: s.mastAglM || 18,
          bearingDeg: s.sectorCenterDeg ?? 45,
          hFovDeg: Math.min(95, Math.max(24, s.sectorWidthDeg || 48)),
          maxRangeM: Math.min(s.maxRangeM || 2800, 3500),
          type: s.type,
        }, { color: col, opacity: 0.32 }));
      }
    }

    // Batteries & range rings (available in both Debrief & Operator COP via ownForceTelemetry)
    const siteBatts = ev?.batteries || run.ownForceTelemetry?.batteries || [];
    for (const b of siteBatts) {
      if (!b.enu) continue;
      const p = enuToThree(b.enu);
      const col = TIER_COLORS[b.tier] || 0x38bdf8;
      const tierRole = b.tier === 'tier1_sam' || b.tier === 'tier2_shorad' || b.tier === 'tier3_point_defense' ? b.tier : 'tier1_sam';
      const fallbackBase = new THREE.Mesh(new THREE.BoxGeometry(40, 26, 40), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.35 }));
      fallbackBase.position.y = 13;
      const base = salvoAssets.instantiate(tierRole, { fallbackNode: fallbackBase, accentColor: col });
      base.position.copy(p);
      groups.sites.add(base);
      const ring = makeCircle(Math.min(b.maxRangeM || 12000, 18000), col, 8);
      ring.position.copy(p);
      groups.rings.add(ring);
    }

    // Civilian Airliners, Coastal Vessels & Reception-Gap Halos
    for (const ct of replay.civilianTraffic || []) {
      civilActors.push(buildCivilActor(ct));
    }

    // Public Evidence Hazards (FIRMS 3D smoke plumes + flood/seismic surface footprints)
    lastHazardSig = '';
    renderWorldHazards(replay.worldContext?.hazards || []);

    const tr = run.truth || null;
    const ownInts = tr?.interceptors || run.ownForceTelemetry?.interceptors || [];

    // Truth Threats (stripped on server in Operator COP mode)
    for (const th of tr?.threats || []) {
      const col = THREAT_COLORS[th.kind] || 0xff5c72;
      const pts = th.samples.map((s) => enuToThree([s[1], s[2], s[3]]));
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: th.lethal ? 0.55 : 0.35 })
      );
      groups.truth.add(line);
      const geom = th.kind === 'ballistic_missile'
        ? new THREE.ConeGeometry(28, 105, 8)
        : th.kind === 'decoy'
          ? new THREE.OctahedronGeometry(26, 0)
          : new THREE.ConeGeometry(22, 72, 6);
      const fallbackThreat = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.5 }));
      if (th.kind !== 'decoy') fallbackThreat.rotation.x = Math.PI / 2;
      const threatRole = ['ballistic_missile', 'cruise_missile', 'one_way_uav', 'decoy'].includes(th.kind) ? th.kind : 'one_way_uav';
      const mesh = salvoAssets.instantiate(threatRole, { fallbackNode: fallbackThreat, accentColor: col });
      mesh.visible = false;
      groups.truth.add(mesh);
      threatActors.push({ th, mesh });
    }

    // Own-force Interceptors (permitted in both Operator COP and Debrief)
    for (const flt of ownInts) {
      if (!flt.samples || flt.samples.length < 2) continue;
      const col = TIER_COLORS[flt.batteryTier] || 0x34d399;
      const pts = flt.samples.map((s) => enuToThree([s[1], s[2], s[3]]));
      const line = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(pts),
        new THREE.LineBasicMaterial({ color: col, transparent: true, opacity: 0.85 })
      );
      line.geometry.setDrawRange(0, 0);
      groups.obs.add(line);
      const fallbackInt = new THREE.Mesh(new THREE.ConeGeometry(16, 56, 6), new THREE.MeshBasicMaterial({ color: 0xffffff }));
      fallbackInt.rotation.x = Math.PI / 2;
      const mesh = salvoAssets.instantiate('interceptor', { fallbackNode: fallbackInt, accentColor: col });
      mesh.visible = false;
      groups.obs.add(mesh);
      intActors.push({ flt, mesh, line });
    }

    // Intercept & Leaker Bursts (only present in Debrief)
    for (const evItem of run.events || []) {
      if ((evItem.kind === 'intercept_kill' || evItem.kind === 'leaker_impact') && evItem.enu) {
        const isKill = evItem.kind === 'intercept_kill';
        const orb = new THREE.Mesh(
          new THREE.SphereGeometry(isKill ? 75 : 95, 14, 10),
          new THREE.MeshBasicMaterial({ color: isKill ? 0xffca63 : 0xff2e4c, transparent: true, opacity: 0.75 })
        );
        orb.position.copy(enuToThree(evItem.enu));
        orb.visible = false;
        groups.truth.add(orb);
        burstActors.push({ tS: evItem.tS, mesh: orb });
      }
    }

    // Shrapnel ground impacts (only present in Debrief)
    const catCol = { building: 0xff2e4c, road: 0xff9e3d, protected_zone: 0xf065d8, open: 0x58e08e };
    for (const imp of (tr?.shrapnelImpacts || []).slice(0, 600)) {
      const m = new THREE.Mesh(
        new THREE.SphereGeometry(imp.hazardous ? 18 : 11, 6, 6),
        new THREE.MeshBasicMaterial({ color: catCol[imp.category] || 0x58e08e })
      );
      const p = enuToThree(imp.enu);
      p.y += 8;
      m.position.copy(p);
      m.visible = false;
      groups.debris.add(m);
      debrisActors.push({ tS: imp.tS, mesh: m });
    }

    // Instanced municipal road closure barriers at road impact sites
    const roadImpacts = (tr?.shrapnelImpacts || []).filter((imp) => imp.category === 'road' && Array.isArray(imp.enu));
    const roadImpactSites = roadImpacts.map((imp) => ({ enu: imp.enu }));
    if (roadImpactSites.length > 0) {
      const visKm = Number(replay.scenario?.visibilityKm ?? 10);
      const variant = visKm < 5 ? 'municipal_barrier_dusty' : 'municipal_barrier_clean';
      groups.roadBarriers.add(salvoAssets.buildInstancedRoadBarriers(roadImpactSites, { variant, enuToThree }));
    }
    const hazDebrisImpacts = (tr?.shrapnelImpacts || []).filter((imp) => imp.hazardous && Array.isArray(imp.enu));
    const hazDebrisSites = hazDebrisImpacts.map((imp) => ({ enu: imp.enu }));
    if (hazDebrisSites.length > 0) {
      groups.roadBarriers.add(salvoAssets.buildInstancedDebrisClusters(hazDebrisSites, { enuToThree }));
    }
    const barrierImpactTimes = [...roadImpacts, ...hazDebrisImpacts]
      .map((imp) => Number(imp.tS))
      .filter((val) => Number.isFinite(val));
    if (barrierImpactTimes.length > 0) {
      firstRoadBarrierS = Math.min(...barrierImpactTimes);
    }

    // Observation fused track pool (strictly EXERCISE_OBSERVATION!)
    for (let i = 0; i < 28; i++) {
      const wire = new THREE.Mesh(
        new THREE.OctahedronGeometry(38, 0),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8, wireframe: true })
      );
      wire.visible = false;
      groups.obs.add(wire);
      obsDotPool.push(wire);
    }

    // Update UI
    document.querySelectorAll('#policy-buttons button').forEach((btn) => {
      const p = btn.dataset.policy;
      btn.classList.toggle('active', p === activePolicy);
      btn.classList.toggle('good-active', p === activePolicy && p !== 'greedy_earliest');
    });

    if (ev) {
      document.getElementById('kpi-grid').innerHTML = `
        <div class="kpi"><div class="k">Defense Score</div><div class="v ${ev.compositeScore >= 75 ? 'good' : ev.compositeScore >= 45 ? 'warn' : 'bad'}">${ev.compositeScore.toFixed(1)}/100</div></div>
        <div class="kpi"><div class="k">Lethal Killed / Leakers</div><div class="v ${ev.leakers === 0 ? 'good' : 'bad'}">${ev.lethalIntercepted}/${ev.lethalThreats} (${ev.leakers} leak)</div></div>
        <div class="kpi"><div class="k">Interceptor Spend</div><div class="v cyan">$${ev.totalCostKUsd.toLocaleString()}k (${ev.shotsFired} shots)</div></div>
        <div class="kpi"><div class="k">Decoy Waste / Air Viol.</div><div class="v ${ev.decoyShotsWasted === 0 && ev.airspaceViolations === 0 ? 'good' : 'warn'}">${ev.decoyShotsWasted} decoy · ${ev.airspaceViolations} air</div></div>
        <div class="kpi"><div class="k">Debris Bldgs / WorldPop</div><div class="v">${ev.debrisBuildingHits} bldg · ~${ev.estimatedPopulationExposed} pop</div></div>
        <div class="kpi"><div class="k">Road Blocked / Detour</div><div class="v">${ev.roadImpact.blockedRoadKm.toFixed(2)}km (+${Math.round(ev.roadImpact.emergencyDetourDelayS || 0)}s)</div></div>
      `;
    } else {
      const launchCount = ownInts.length;
      const trackFramesCount = (run.observations?.trackFrames || []).length;
      document.getElementById('kpi-grid').innerHTML = `
        <div class="kpi"><div class="k">View Partition</div><div class="v warn">OBSERVATION</div></div>
        <div class="kpi"><div class="k">Own Launches</div><div class="v cyan">${launchCount} missiles</div></div>
        <div class="kpi"><div class="k">Fused Frames</div><div class="v">${trackFramesCount} ticks</div></div>
        <div class="kpi"><div class="k">Truth &amp; Eval</div><div class="v warn">SEALED</div></div>
      `;
    }

    const d = replay.comparison?.wtaVsGreedy;
    const db = document.getElementById('delta-banner');
    if (d && Object.keys(d).length) {
      db.innerHTML = `<div class="delta-banner"><strong>WTA vs Greedy:</strong> Score <strong class="${d.scoreDelta >= 0 ? 'good' : 'bad'}">${d.scoreDelta >= 0 ? '+' : ''}${d.scoreDelta}</strong> · Cost Saved <strong class="good">$${d.costSavedKUsd.toLocaleString()}k (${d.costSavedPct}%)</strong> · Decoy Δ <strong>${d.decoyWasteDelta}</strong></div>`;
    } else {
      db.innerHTML = '';
    }

    const rows = Object.entries(replay.comparison?.policies || {}).map(([p, r]) =>
      `<div class="track-row"><span>${POLICY_LABELS[p] || p}</span><span>${r.compositeScore} pts · ${r.leakers}L · $${r.totalCostKUsd}k</span></div>`
    );
    document.getElementById('policy-table').innerHTML = rows.join('') || '<div style="font-size:10.5px;color:var(--muted);">Unlock Evaluator Debrief to view policy scoring.</div>';

    const showLaunches = !ev;
    const evHtml = (run.events || [])
      .filter((x) => showLaunches || x.kind !== 'launch')
      .slice(0, 40)
      .map((x) => {
        const cls = x.kind === 'intercept_kill' ? 'good' : x.kind === 'leaker_impact' ? 'bad' : x.kind === 'launch' ? 'cyan' : 'warn';
        const targetRef = x.threatId || x.trackId || '';
        return `<div class="event-item"><span class="cyan">t=${x.tS}s</span> <span class="${cls}">${x.kind.replace(/_/g, ' ')}</span> ${targetRef} ${x.batteryId ? `← ${x.batteryId}` : ''}</div>`;
      })
      .join('');
    document.getElementById('event-log').innerHTML = evHtml || '<span style="color:var(--muted);">No operator-visible events.</span>';

    const trEnds = (tr?.threats || []).map((t) => t.endS + 6);
    const tfEnds = (run.observations?.trackFrames || []).map((f) => f.tS + 4);
    maxTime = Math.max(25, Number(replay.scenario?.durationS || 60), ...trEnds, ...tfEnds);
    document.getElementById('time-slider').max = String(Math.ceil(maxTime));
    simTime = 0;
    updateAtTime(0);
  }

  function updateAtTime(t) {
    if (!replay) return;
    const run = replay.runs[activePolicy];
    if (!run) return;
    document.getElementById('time-slider').value = String(t);
    document.getElementById('time-readout').textContent = `t = ${t.toFixed(1)}s`;

    // Civilian airliners & coastal vessels (supports multi-waypoint historical playback + reception-gap halo)
    for (const a of civilActors) {
      let pos = null;
      let nxt = null;
      const samps = a.track.samples;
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
        const s = a.track.start_enu, v = a.track.vel_enu;
        pos = enuToThree([s[0] + v[0] * t, s[1] + v[1] * t, s[2] + v[2] * t]);
        nxt = enuToThree([s[0] + v[0] * (t + 1), s[1] + v[1] * (t + 1), s[2] + v[2] * (t + 1)]);
      }
      a.group.position.copy(pos);
      if (pos.distanceToSquared(nxt) > 1e-4) a.group.lookAt(nxt);
      if (a.gapHalo) {
        let inGap = false;
        let unc = 0;
        for (const gp of a.track.gaps || []) {
          if (t >= gp.fromS && t <= gp.toS) {
            inGap = true;
            const elapsed = Math.max(0, t - gp.fromS);
            unc = a.track.kind === 'commercial_vessel' ? Math.min(450, 6 * elapsed) : Math.min(1800, 35 * elapsed);
            break;
          }
        }
        a.gapHalo.visible = inGap;
        if (inGap) {
          const pulse = 1 + 0.08 * Math.sin(t * 5.0);
          const rad = Math.max(180, unc) * pulse;
          a.gapHalo.scale.set(rad, rad, 1);
        }
      }
    }

    // Threats
    for (const a of threatActors) {
      const st = interpSampleList(a.th.samples, t);
      if (st) {
        a.mesh.visible = true;
        a.mesh.position.copy(st.pos);
        if (st.pos.distanceToSquared(st.next) > 1e-4) a.mesh.lookAt(st.next);
      } else {
        a.mesh.visible = false;
      }
    }

    // Interceptors
    for (const a of intActors) {
      const st = interpSampleList(a.flt.samples, t);
      let cnt = 0;
      for (let i = 0; i < a.flt.samples.length; i++) {
        if (a.flt.samples[i][0] <= t) cnt = i + 1;
        else break;
      }
      a.line.geometry.setDrawRange(0, cnt);
      if (st) {
        a.mesh.visible = true;
        a.mesh.position.copy(st.pos);
        if (st.pos.distanceToSquared(st.next) > 1e-4) a.mesh.lookAt(st.next);
      } else {
        a.mesh.visible = false;
      }
    }

    // Bursts
    for (const b of burstActors) {
      const age = t - b.tS;
      if (age >= 0 && age <= 3.0) {
        b.mesh.visible = true;
        const u = age / 3.0;
        b.mesh.scale.setScalar(0.4 + u * 2.2);
        b.mesh.material.opacity = (1 - u) * 0.85;
      } else {
        b.mesh.visible = false;
      }
    }

    // Debris ground hits & time-gated road barriers
    for (const d of debrisActors) d.mesh.visible = t >= d.tS;
    const rbToggle = document.getElementById('tog-road-barriers');
    groups.roadBarriers.visible = (rbToggle ? rbToggle.checked : true) && t >= firstRoadBarrierS;

    // Live Magazine HUD (memoized so playback does not thrash DOM 60fps)
    const magFrames = run.magazineTimeline || [];
    let curMags = null;
    let magIdx = -1;
    for (let i = 0; i < magFrames.length; i++) {
      if (magFrames[i].tS <= t) { curMags = magFrames[i].magazines; magIdx = i; }
      else break;
    }
    const magKey = `${activePolicy}:${magIdx}`;
    if (magKey !== lastMagRenderKey) {
      lastMagRenderKey = magKey;
      const batts = run.evaluation?.batteries || run.ownForceTelemetry?.batteries || (replay.scenario?.batteries || []).map((b) => ({
        id: b.id,
        label: b.label || b.id,
        color: b.tier === 'tier1_sam' ? '#38bdf8' : b.tier === 'tier2_shorad' ? '#34d399' : '#fbbf24',
        magazineInitial: b.magazine || 8,
        magazineRemaining: b.magazine || 8,
        costKUsd: b.tier === 'tier1_sam' ? 1200 : b.tier === 'tier2_shorad' ? 180 : 18,
        shotsFired: '—',
        kills: '—',
      }));
      document.getElementById('magazine-bars').innerHTML = batts.map((b) => {
        const rem = curMags ? (curMags[b.id] ?? b.magazineRemaining) : b.magazineInitial;
        const pct = Math.round((rem / Math.max(1, b.magazineInitial)) * 100);
        const killsLabel = b.kills !== undefined && b.kills !== '—' ? `${b.kills} kills` : 'COP';
        return `
          <div class="mag-card">
            <div class="mag-head"><span style="color:${b.color};">${b.label}</span><span>${rem}/${b.magazineInitial}</span></div>
            <div class="mag-bar"><div class="mag-fill" style="width:${pct}%;background:${b.color};"></div></div>
            <div class="mag-meta"><span>$${b.costKUsd}k/shot</span><span>${b.shotsFired} fired · ${killsLabel}</span></div>
          </div>`;
      }).join('');
    }

    // Fused Track COP (strictly EXERCISE_OBSERVATION, memoized DOM updates)
    const tFrames = run.observations?.trackFrames || [];
    let curTracks = [];
    let trkIdx = -1;
    for (let i = 0; i < tFrames.length; i++) {
      if (tFrames[i].tS <= t) { curTracks = tFrames[i].tracks || []; trkIdx = i; }
      else break;
    }
    obsDotPool.forEach((m, i) => {
      const tr = curTracks[i];
      if (tr) {
        m.visible = true;
        m.position.copy(enuToThree(tr.posEnu));
        m.material.color.setHex(tr.iffCooperative ? 0x7dd3fc : tr.topClass === 'decoy' ? 0xfde047 : 0x38bdf8);
      } else {
        m.visible = false;
      }
    });
    const trkKey = `${activePolicy}:${trkIdx}`;
    if (trkKey !== lastTrackRenderKey) {
      lastTrackRenderKey = trkKey;
      document.getElementById('track-list').innerHTML = curTracks.length
        ? curTracks.map((tr) => `<div class="track-row"><span>${tr.trackId} (${tr.topClass.replace('_', ' ')})</span><span>${tr.speedMps}m/s · p=${Math.round((tr.classProbs[tr.topClass] || 0) * 100)}%</span></div>`).join('')
        : '<div style="font-size:11px;color:var(--muted);">No active fused tracks at this instant.</div>';
    }
  }

  // --- Phase 4: Live Interactive Command-in-the-Loop Exercise (EXERCISE_OBSERVATION only) ---
  const SESSIONS_BASE = USES_GO_GATEWAY ? '/api/v1/sim-platform/sessions' : `${API_BASE}/sessions`;
  let liveSession = null;
  let lastLiveSessionId = null;
  let liveAbort = null;
  let liveStepTimer = null;
  let livePaused = false;
  let liveIntPool = [];

  function ensureLivePools() {
    while (liveIntPool.length < 32) {
      const cone = new THREE.Mesh(
        new THREE.ConeGeometry(18, 60, 6),
        new THREE.MeshBasicMaterial({ color: 0x34d399 })
      );
      cone.rotation.x = Math.PI / 2;
      const inst = salvoAssets.instantiate('interceptor', { fallbackNode: cone, accentColor: 0x34d399 });
      inst.visible = false;
      inst.userData._fallbackCone = cone;
      groups.obs.add(inst);
      liveIntPool.push(inst);
    }
    while (obsDotPool.length < 28) {
      const wire = new THREE.Mesh(
        new THREE.OctahedronGeometry(38, 0),
        new THREE.MeshBasicMaterial({ color: 0x38bdf8, wireframe: true })
      );
      wire.visible = false;
      groups.obs.add(wire);
      obsDotPool.push(wire);
    }
  }

  function syncLiveButtons() {
    const toggleBtn = document.getElementById('btn-live-toggle');
    const hfBtn = document.getElementById('btn-live-holdfire');
    const expBtn = document.getElementById('btn-export-ledger');
    const badge = document.getElementById('live-badge');
    const isLive = Boolean(liveSession);
    if (toggleBtn) {
      toggleBtn.textContent = isLive ? '⏹ Stop Live' : '▶ Start Live';
      toggleBtn.classList.toggle('primary', !isLive);
      toggleBtn.classList.toggle('active', isLive);
    }
    if (hfBtn) {
      hfBtn.disabled = !isLive;
      hfBtn.classList.toggle('active', Boolean(liveSession?.holdFire));
      hfBtn.textContent = liveSession?.holdFire ? '✅ Clear Hold Fire' : '🛑 Hold Fire';
    }
    if (expBtn) {
      const sid = liveSession?.sessionId || lastLiveSessionId;
      expBtn.disabled = !sid;
      expBtn.title = sid
        ? `Download immutable Live LVC world-context ledger JSON for session ${sid}`
        : 'Start a Live LVC session to record & export world-context ledger JSON';
    }
    if (badge) {
      if (!isLive) {
        badge.textContent = 'REPLAY';
        badge.className = 'badge';
      } else if (liveSession.status === 'completed') {
        badge.textContent = 'LIVE DONE';
        badge.className = 'badge good';
      } else if (livePaused) {
        badge.textContent = 'LIVE PAUSED';
        badge.className = 'badge warn';
      } else {
        badge.textContent = 'LIVE COP';
        badge.className = 'badge good';
      }
    }
  }

  async function sendLiveCommand(kind, payload = {}) {
    if (!liveSession) return;
    try {
      const res = await fetch(`${SESSIONS_BASE}/${encodeURIComponent(liveSession.sessionId)}/commands`, {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ kind, payload }),
      });
      if (res.ok && !USES_GO_GATEWAY) {
        const snap = await res.json();
        if (snap.observation) applyLiveSnapshot(snap);
      }
    } catch (err) {
      console.warn('Live command error:', err);
    }
  }

  async function controlLiveSession(action, timeScale = playSpeed) {
    if (!liveSession) return;
    if (action === 'pause') livePaused = true;
    if (action === 'resume') livePaused = false;
    syncLiveButtons();
    if (USES_GO_GATEWAY) {
      await fetch(`${SESSIONS_BASE}/${encodeURIComponent(liveSession.sessionId)}/control`, {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action, timeScale }),
      }).catch(() => {});
    }
  }

  function applyLiveSnapshot(snap) {
    if (!snap || !liveSession) return;
    liveSession = { ...liveSession, ...snap };
    ensureLivePools();

    // Hide sealed truth/debris/barrier layers during live EXERCISE_OBSERVATION COP!
    groups.truth.visible = false;
    groups.debris.visible = false;
    groups.roadBarriers.visible = false;
    intActors.forEach((a) => { a.mesh.visible = false; a.line.visible = false; });

    const obs = snap.observation || {};
    const vt = Number(snap.virtualTimeS || 0);
    const dur = Number(snap.durationS || 115);
    document.getElementById('time-slider').max = String(Math.ceil(dur));
    document.getElementById('time-slider').value = String(vt);
    document.getElementById('time-readout').textContent = `LIVE t = ${vt.toFixed(1)}s`;

    // Sync active policy buttons
    document.querySelectorAll('#policy-buttons button').forEach((btn) => {
      const p = btn.dataset.policy;
      btn.classList.toggle('active', p === snap.policy);
      btn.classList.toggle('good-active', p === snap.policy && p !== 'greedy_earliest');
    });

    // Live fused tracks (strictly EXERCISE_OBSERVATION)
    const tracks = obs.tracks || [];
    obsDotPool.forEach((m, i) => {
      const tr = tracks[i];
      if (tr) {
        m.visible = true;
        m.position.copy(enuToThree(tr.posEnu));
        m.material.color.setHex(tr.iffCooperative ? 0x7dd3fc : tr.topClass === 'decoy' ? 0xfde047 : 0x38bdf8);
      } else {
        m.visible = false;
      }
    });

    // Live own-force airborne interceptors
    const activeInts = obs.activeInterceptors || [];
    liveIntPool.forEach((m, i) => {
      const f = activeInts[i];
      if (f && f.enu) {
        const nextPos = enuToThree(f.enu);
        const key = f.id || f.flightId || `${f.batteryId || ''}:${i}`;
        const prev = m.userData._intKey === key ? m.userData._lastPos : null;
        m.visible = true;
        m.position.copy(nextPos);
        if (Array.isArray(f.velEnu)) {
          const vel = enuToThree(f.velEnu);
          if (vel.lengthSq() > 1e-4) m.lookAt(nextPos.clone().add(vel));
        } else if (prev && prev.distanceToSquared(nextPos) > 1e-4) {
          m.lookAt(nextPos.clone().add(nextPos.clone().sub(prev)));
        }
        m.userData._intKey = key;
        m.userData._lastPos = nextPos.clone();
        const tierCol = TIER_COLORS[f.batteryTier] || 0x34d399;
        salvoAssets.setAccentColor(m, tierCol);
        if (m.userData._fallbackCone?.material?.color) {
          m.userData._fallbackCone.material.color.setHex(tierCol);
        }
      } else {
        m.visible = false;
        m.userData._intKey = null;
        m.userData._lastPos = null;
      }
    });

    // Live civilian airliners & vessels (upserts dynamically arriving live ADS-B/AIS tracks + gap halos)
    const liveCivList = obs.civilianTraffic || [];
    const existingById = new Map(civilActors.map((a) => [a.track.id, a]));
    for (const liveC of liveCivList) {
      let actor = existingById.get(liveC.id);
      if (!actor && liveC.enu) {
        actor = buildCivilActor(liveC);
        civilActors.push(actor);
        existingById.set(liveC.id, actor);
      }
      if (actor && liveC.enu) {
        const nextPos = enuToThree(liveC.enu);
        const prevPos = actor.hasPos ? actor.group.position.clone() : null;
        actor.group.position.copy(nextPos);
        if (Array.isArray(liveC.velEnu)) {
          const vel = enuToThree(liveC.velEnu);
          if (vel.lengthSq() > 1e-4) actor.group.lookAt(nextPos.clone().add(vel));
        } else if (prevPos && prevPos.distanceToSquared(nextPos) > 1e-3) {
          actor.group.lookAt(nextPos.clone().add(nextPos.clone().sub(prevPos)));
        }
        actor.hasPos = true;
        if (actor.gapHalo) {
          const inGap = Boolean(liveC.inGap);
          actor.gapHalo.visible = inGap;
          if (inGap) {
            const rad = Math.max(180, Number(liveC.uncertaintyM || 350)) * (1 + 0.08 * Math.sin(vt * 5.0));
            actor.gapHalo.scale.set(rad, rad, 1);
          }
        }
      }
    }
    if (Array.isArray(obs.hazards)) {
      renderWorldHazards(obs.hazards);
    }
    const wbEl = document.getElementById('world-badges');
    if (wbEl && (obs.worldContext || snap.worldContextStatus)) {
      wbEl.innerHTML = formatWorldBadgesHtml(
        obs.worldContext || replay?.worldContext?.provenance || null,
        snap.worldLedgerCount ?? obs.worldLedgerCount ?? snap.worldContextStatus?.ledgerEntryCount ?? 0,
        snap.worldContextStatus
      );
    }
    renderWorldMetarStrip(obs.worldContext || replay?.worldContext?.provenance || null, replay?.worldContext?.weather || null);

    // Live battery magazines with interactive TOGGLE_BATTERY
    const batts = obs.batteries || [];
    document.getElementById('magazine-bars').innerHTML = batts.map((b) => {
      const pct = Math.round((b.magazineRemaining / Math.max(1, b.magazineInitial)) * 100);
      const stateBadge = b.enabled ? 'ONLINE' : 'OFFLINE';
      return `
        <div class="mag-card" style="opacity:${b.enabled ? 1 : 0.5};">
          <div class="mag-head">
            <span style="color:${b.color};">${b.label}</span>
            <span>${b.magazineRemaining}/${b.magazineInitial} <button class="chip" data-toggle-batt="${b.id}" data-next-enabled="${!b.enabled}" style="padding:1px 5px;font-size:9.5px;">${stateBadge}</button></span>
          </div>
          <div class="mag-bar"><div class="mag-fill" style="width:${pct}%;background:${b.color};"></div></div>
          <div class="mag-meta"><span>$${b.costKUsd}k/shot</span><span>${b.shotsFired} fired · ${b.activeInterceptors} in air</span></div>
        </div>`;
    }).join('');
    document.querySelectorAll('#magazine-bars button[data-toggle-batt]').forEach((btn) => {
      btn.onclick = () => sendLiveCommand('TOGGLE_BATTERY', { batteryId: btn.dataset.toggleBatt, enabled: btn.dataset.nextEnabled === 'true' });
    });

    // Live Fused Track COP with interactive PRIORITIZE_TRACK and ENGAGE_TRACK
    document.getElementById('track-list').innerHTML = tracks.length
      ? tracks.map((tr) => `
          <div class="track-row">
            <span>${tr.prioritized ? '★ ' : ''}${tr.trackId} (${tr.topClass.replace('_', ' ')})</span>
            <span style="display:flex;align-items:center;gap:4px;">
              ${tr.speedMps}m/s
              ${tr.iffCooperative ? '<span class="cyan">IFF</span>' : `<button class="chip ${tr.prioritized ? 'active' : ''}" data-prioritize-track="${tr.trackId}" title="Toggle WTA priority" style="padding:1px 5px;font-size:9.5px;">★</button><button class="chip" data-engage-track="${tr.trackId}" style="padding:1px 5px;font-size:9.5px;">Engage</button>`}
            </span>
          </div>`).join('')
      : '<div style="font-size:11px;color:var(--muted);">Scanning airspace — no fused tracks yet.</div>';
    document.querySelectorAll('#track-list button[data-prioritize-track]').forEach((btn) => {
      btn.onclick = () => sendLiveCommand('PRIORITIZE_TRACK', { trackId: btn.dataset.prioritizeTrack });
    });
    document.querySelectorAll('#track-list button[data-engage-track]').forEach((btn) => {
      btn.onclick = () => sendLiveCommand('ENGAGE_TRACK', { trackId: btn.dataset.engageTrack });
    });

    // Live KPIs & Operator Events
    const totalShots = batts.reduce((s, b) => s + Number(b.shotsFired || 0), 0);
    document.getElementById('kpi-grid').innerHTML = `
      <div class="kpi"><div class="k">Live Mode</div><div class="v good">INTERACTIVE COP</div></div>
      <div class="kpi"><div class="k">Weapons Control</div><div class="v ${snap.holdFire ? 'bad' : 'good'}">${snap.holdFire ? 'HOLD FIRE' : 'WEAPONS FREE'}</div></div>
      <div class="kpi"><div class="k">Fused Tracks</div><div class="v cyan">${tracks.length} active</div></div>
      <div class="kpi"><div class="k">Own Launches</div><div class="v">${totalShots} (${activeInts.length} in flight)</div></div>
    `;
    const evs = (obs.recentEvents || []).slice().reverse();
    document.getElementById('event-log').innerHTML = evs.length
      ? evs.map((x) => {
          const detail = x.kind === 'world_context_sync'
            ? `${x.observedTraffic ?? 0} obs · vis ${x.visibilityKm ?? '—'}km${x.smokePlumes ? ` · ${x.smokePlumes} plumes` : ''}`
            : `${x.command || x.trackId || ''} ${x.batteryId ? `← ${x.batteryId}` : ''}`;
          return `<div class="event-item"><span class="cyan">t=${x.tS}s</span> <span class="warn">${x.kind.replace(/_/g, ' ')}</span> ${detail}</div>`;
        }).join('')
      : '<span style="color:var(--muted);">Waiting for live operator or sensor events…</span>';

    if (snap.completed || snap.status === 'completed' || snap.status === 'stopped') {
      liveSession.status = snap.completed ? 'completed' : 'stopped';
      if (liveStepTimer) { clearInterval(liveStepTimer); liveStepTimer = null; }
      statusEl.textContent = `Live Exercise ${liveSession.status} at t=${vt.toFixed(1)}s (EXERCISE_OBSERVATION).`;
    }
    syncLiveButtons();
  }

  async function stopLiveSession() {
    if (!liveSession) return;
    const sid = liveSession.sessionId;
    if (liveAbort) { liveAbort.abort(); liveAbort = null; }
    if (liveStepTimer) { clearInterval(liveStepTimer); liveStepTimer = null; }
    liveIntPool.forEach((m) => { m.visible = false; });
    liveSession = null;
    livePaused = false;
    syncLiveButtons();
    await fetch(`${SESSIONS_BASE}/${encodeURIComponent(sid)}/stop`, {
      method: 'POST',
      headers: apiHeaders(),
    }).catch(() => {});
    // Restore replay view
    groups.truth.visible = document.getElementById('tog-truth')?.checked ?? true;
    groups.debris.visible = document.getElementById('tog-debris')?.checked ?? true;
    groups.hazards.visible = document.getElementById('tog-hazards')?.checked ?? true;
    intActors.forEach((a) => { a.line.visible = true; });
    if (replay) {
      buildPolicyScene(activePolicy);
      const wbEl = document.getElementById('world-badges');
      if (wbEl) wbEl.innerHTML = formatWorldBadgesHtml(replay.worldContext?.provenance || null, 0, null);
      renderWorldMetarStrip(replay.worldContext?.provenance || null, replay.worldContext?.weather || null);
    }
    syncViewScopeUI('');
    statusEl.textContent = 'Returned to replay mode.';
  }

  function formatWorldBadgesHtml(prov, ledgerCount = 0, liveStatus = null) {
    if (!prov && !liveStatus) return '';
    const wcCls = (b) => (b === 'OBSERVED' ? 'good' : b === 'SYNTHETIC' ? 'warn' : '');
    const mode = prov?.mode || liveStatus?.mode || 'synthetic_baseline';
    let html = `<span class="badge ${mode === 'synthetic_baseline' ? 'warn' : 'good'}">WORLD: ${String(mode).replaceAll('_', ' ')}</span>`;
    for (const b of prov?.badges || []) {
      if (!b.badge || b.badge === 'NONE') continue;
      html += `<span class="badge ${wcCls(b.badge)}" title="${b.origin || ''}">${b.layer.toUpperCase()}: ${b.badge}</span>`;
    }
    if (liveStatus && typeof liveStatus === 'object') {
      const nTr = Number(liveStatus.liveTrackCount || 0);
      const nUp = Number(liveStatus.updateCount || ledgerCount || 0);
      html += `<span class="badge good" title="Live LVC polling active (${liveStatus.lastPolledAt || ''})">LVC LIVE · ${nTr} tracks · ×${nUp}</span>`;
    } else if (ledgerCount > 0) {
      html += `<span class="badge good">LVC SYNC ×${ledgerCount}</span>`;
    }
    return html;
  }

  function renderWorldMetarStrip(prov, weatherObj = null) {
    const el = document.getElementById('world-metar-strip');
    if (!el) return;
    const stations = (prov?.weatherStations && prov.weatherStations.length
      ? prov.weatherStations
      : weatherObj?.stationIds) || [];
    const windMps = prov?.surfaceWindMps ?? weatherObj?.windSpeedMps ?? null;
    const visKm = prov?.visibilityKm ?? weatherObj?.visibilityKm ?? null;
    const tempC = weatherObj?.temperatureC ?? null;
    const smokeN = Number(prov?.smokePlumeCount ?? 0);
    const hazN = Number(prov?.hazardCount ?? 0);
    const obsTr = Number(prov?.trafficObservedCount ?? 0);
    const mode = prov?.mode || 'synthetic_baseline';
    const hasObserved = stations.length > 0 || windMps != null || visKm != null || hazN > 0 || obsTr > 0;
    if (mode === 'synthetic_baseline' && !hasObserved) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }
    const parts = [];
    if (stations.length) parts.push(`METAR ${stations.slice(0, 3).join(',')}`);
    else parts.push(mode === 'synthetic_baseline' ? 'ERA5' : 'WORLD');
    if (windMps != null && Number.isFinite(Number(windMps))) parts.push(`Wind ${Number(windMps).toFixed(1)} m/s`);
    if (visKm != null && Number.isFinite(Number(visKm))) parts.push(`Vis ${Number(visKm).toFixed(1)} km`);
    if (tempC != null && Number.isFinite(Number(tempC))) parts.push(`${Number(tempC).toFixed(0)}°C`);
    if (obsTr > 0) parts.push(`${obsTr} obs traffic`);
    if (hazN > 0) parts.push(`${hazN} hazard${hazN === 1 ? '' : 's'}${smokeN > 0 ? ` (${smokeN} smoke)` : ''}`);
    el.textContent = parts.join(' · ');
    el.style.display = 'block';
  }

  async function exportLiveWorldLedger() {
    const sid = liveSession?.sessionId || lastLiveSessionId;
    if (!sid) return;
    if (!USES_GO_GATEWAY) {
      statusEl.textContent = 'LVC world-context ledger export requires EMAD Gateway (/api/v1/sim-platform).';
      return;
    }
    statusEl.textContent = `Fetching LVC world-context ledger for ${sid}…`;
    const res = await fetch(`${SESSIONS_BASE}/${encodeURIComponent(sid)}/world-ledger`, {
      headers: apiHeaders(),
      cache: 'no-store',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `emad-lvc-ledger-${sid}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const n = Number(data.entryCount ?? (data.entries || []).length ?? 0);
    statusEl.textContent = `Exported LVC ledger (${n} ${n === 1 ? 'entry' : 'entries'}${data.blobKey ? ' · S3 archived' : ''}).`;
  }

  async function startLiveSession() {
    if (!replay) return;
    if (liveSession) { await stopLiveSession(); return; }
    const base = replay.sourceDraft ? JSON.parse(JSON.stringify(replay.sourceDraft)) : { environmentId: replay.environmentId };
    base.policy = activePolicy;
    base.timeScale = playSpeed;
    if (!base.worldContext || base.worldContext.mode === 'synthetic_baseline') {
      base.worldContext = {
        mode: 'live_lvc_stream',
        temporalLens: 'latest',
        blendSyntheticFallback: true,
        enableTraffic: true,
        enableWeather: true,
        enableHazards: true,
      };
    }
    statusEl.textContent = 'Starting live interactive Salvo exercise (EXERCISE_OBSERVATION)…';
    const res = await fetch(SESSIONS_BASE, {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(base),
    });
    const initSnap = await res.json();
    if (!res.ok) throw new Error(initSnap.error || `Live session HTTP ${res.status}`);

    liveSession = initSnap;
    lastLiveSessionId = initSnap.sessionId;
    livePaused = false;
    playing = true;
    playBtn.textContent = '⏸ Pause';
    playBtn.classList.add('active');
    syncViewScopeUI('LIVE EXERCISE_OBSERVATION COP — Sealed truth hidden while exercise is active.');
    applyLiveSnapshot(initSnap);
    statusEl.textContent = `Live session ${initSnap.sessionId} active (${USES_GO_GATEWAY ? 'Go SSE clock' : 'Python step loop'}).`;

    if (USES_GO_GATEWAY) {
      liveAbort = new AbortController();
      (async () => {
        try {
          const evRes = await fetch(`${SESSIONS_BASE}/${encodeURIComponent(initSnap.sessionId)}/events`, {
            headers: apiHeaders({ Accept: 'text/event-stream' }),
            signal: liveAbort.signal,
          });
          if (!evRes.ok || !evRes.body) return;
          const reader = evRes.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const chunks = buf.split('\n\n');
            buf = chunks.pop() || '';
            for (const chunk of chunks) {
              const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
              if (dataLine) {
                try { applyLiveSnapshot(JSON.parse(dataLine.slice(5).trim())); } catch {}
              }
            }
          }
        } catch (err) {
          if (err?.name !== 'AbortError') console.warn('Live SSE closed:', err);
        }
      })();
    } else {
      let inFlight = false;
      liveStepTimer = setInterval(async () => {
        if (!liveSession || livePaused || inFlight || liveSession.completed || liveSession.stopped) return;
        inFlight = true;
        try {
          const ticks = Math.max(1, Math.round(playSpeed));
          const stRes = await fetch(`${SESSIONS_BASE}/${encodeURIComponent(liveSession.sessionId)}/step`, {
            method: 'POST',
            headers: apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ ticks }),
          });
          if (stRes.ok) applyLiveSnapshot(await stRes.json());
        } finally {
          inFlight = false;
        }
      }, 250);
    }
  }

  function moveCamera(preset) {
    const a0 = (replay?.assets || [])[0];
    const hub = a0 ? enuToThree(a0.enu) : sceneCenter;
    if (preset === 'overview') {
      controls.target.copy(sceneCenter);
      camera.position.copy(sceneCenter).add(new THREE.Vector3(sceneSize * 0.56, sceneSize * 0.42, sceneSize * 0.58));
    } else if (preset === 'top') {
      controls.target.copy(sceneCenter);
      camera.position.copy(sceneCenter).add(new THREE.Vector3(0, sceneSize * 0.95, 60));
    } else if (preset === 'hub') {
      controls.target.copy(hub);
      camera.position.copy(hub).add(new THREE.Vector3(1200, 900, 1400));
    } else if (preset === 'ingress') {
      controls.target.copy(sceneCenter);
      camera.position.copy(sceneCenter).add(new THREE.Vector3(-sceneSize * 0.52, sceneSize * 0.25, sceneSize * 0.48));
    }
  }

  let activeViewScope = new URLSearchParams(window.location.search).get('view') === 'operator' ? 'operator' : 'debrief';
  let currentEp = null;

  function syncViewScopeUI(noteText = '') {
    const opBtn = document.getElementById('btn-view-operator');
    const debBtn = document.getElementById('btn-view-debrief');
    const noteEl = document.getElementById('view-scope-note');
    if (opBtn) opBtn.classList.toggle('active', activeViewScope === 'operator');
    if (debBtn) debBtn.classList.toggle('active', activeViewScope === 'debrief');
    if (noteEl) {
      if (noteText) {
        noteEl.textContent = noteText;
        noteEl.style.display = 'block';
      } else if (activeViewScope === 'operator') {
        noteEl.textContent = 'EXERCISE_OBSERVATION ONLY — Sealed raid truth, decoy flags & evaluation stripped on server.';
        noteEl.style.display = 'block';
      } else {
        noteEl.style.display = 'none';
      }
    }
  }

  async function loadBundle(ep, resetCam = true) {
    currentEp = ep;
    stageEl.textContent = 'Fetching 3D Salvo replay bundle…';
    const sep = ep.replayUrl.includes('?') ? '&' : '?';
    let repRes = await fetch(`${ep.replayUrl}${sep}view=${encodeURIComponent(activeViewScope)}`, { headers: apiHeaders(), cache: 'no-store' });
    let scopeNote = '';
    if (repRes.status === 403 && activeViewScope === 'debrief') {
      activeViewScope = 'operator';
      scopeNote = 'Debrief truth requires sim.truth.read authorization — showing Operator COP (EXERCISE_OBSERVATION).';
      repRes = await fetch(`${ep.replayUrl}${sep}view=operator`, { headers: apiHeaders(), cache: 'no-store' });
    }
    if (!repRes.ok) throw new Error(`Salvo replay HTTP ${repRes.status}`);
    replay = await repRes.json();
    if (replay.truthRedacted) activeViewScope = 'operator';
    syncViewScopeUI(scopeNote);
    await loadEnvGeometry(replay, ep);

    document.getElementById('scenario-title').textContent = replay.scenario.title || 'Multi-Threat Salvo';
    const threatBadge = replay.truthRedacted
      ? '<span class="badge warn">EXERCISE_OBSERVATION COP</span>'
      : `<span class="badge">${(replay.scenario.threats || []).length} threats</span>`;
    const worldHtml = formatWorldBadgesHtml(replay.worldContext?.provenance || null, 0, '');
    document.getElementById('env-badges').innerHTML =
      threatBadge +
      `<span class="badge">${(replay.scenario.batteries || []).length} batteries</span>` +
      `<span class="badge good">${replay.engineVersion}</span>` +
      `<span id="world-badges">${worldHtml}</span>`;
    renderWorldMetarStrip(replay.worldContext?.provenance || null, replay.worldContext?.weather || null);
    syncLiveButtons();
    statusEl.textContent = `Manifest ${replay.environment.manifestSha256.slice(0, 12)}… · Computed in ${replay.elapsedS}s`;

    const sw = document.getElementById('run-switcher');
    sw.innerHTML = ep.runs.filter((r) => r.status === 'completed')
      .map((r) => `<option value="${r.jobId}" ${r.jobId === ep.jobId ? 'selected' : ''}>${r.jobId.slice(-6)}${r.threatCount != null ? ` · ${r.threatCount}T` : ''}</option>`)
      .join('');

    const polBtns = document.getElementById('policy-buttons');
    polBtns.innerHTML = (replay.policies || ['greedy_earliest', 'combinatorial_wta'])
      .map((p) => `<button class="chip" data-policy="${p}">${POLICY_LABELS[p] || p}</button>`)
      .join('');
    polBtns.querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        if (liveSession) sendLiveCommand('SET_POLICY', { policy: b.dataset.policy });
        else buildPolicyScene(b.dataset.policy);
      };
    });

    const sd = replay.sourceDraft || {};
    document.getElementById('wi-decoys').value = String(sd.raid?.decoys ?? 3);
    document.getElementById('wi-uavs').value = String(sd.raid?.uavs ?? 5);
    document.getElementById('wi-cruise').value = String(sd.raid?.cruiseMissiles ?? 2);
    document.getElementById('wi-ballistic').value = String(sd.raid?.ballisticMissiles ?? 1);
    document.getElementById('wi-vis').value = String(sd.visibilityKm ?? 10);
    document.getElementById('wi-seed').value = String(sd.seed ?? replay.scenario.seed ?? 20261127);
    const wiBtn = document.getElementById('btn-whatif-run');
    const wiSt = document.getElementById('wi-status');
    if (wiBtn) wiBtn.disabled = Boolean(replay.truthRedacted);
    if (wiSt) wiSt.textContent = replay.truthRedacted ? 'Switch to Evaluator Debrief to edit sealed raid composition.' : '';

    const pref = replay.runs.combinatorial_wta ? 'combinatorial_wta' : replay.policies[0];
    buildPolicyScene(pref);
    if (resetCam) moveCamera('overview');
    overlayEl.classList.add('hidden');
  }

  // Controls & bindings
  document.querySelectorAll('.collapse-btn[data-target]').forEach((b) => {
    b.onclick = () => {
      const p = document.getElementById(b.dataset.target);
      p.classList.toggle('collapsed');
      b.textContent = p.classList.contains('collapsed') ? '▸' : '▾';
    };
  });
  const toggleHud = () => document.body.classList.toggle('hud-hidden');
  document.getElementById('btn-hud-hide').onclick = toggleHud;
  document.getElementById('hud-restore-pill').onclick = toggleHud;

  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.tab-btn').forEach((x) => x.classList.toggle('active', x === b));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === `tab-${b.dataset.tab}`));
    };
  });

  const togMap = { 'tog-truth': groups.truth, 'tog-obs': groups.obs, 'tog-civil': groups.civil, 'tog-hazards': groups.hazards, 'tog-debris': groups.debris, 'tog-road-barriers': groups.roadBarriers, 'tog-rings': groups.rings, 'tog-buildings': groups.buildings, 'tog-imagery': groups.imagery };
  Object.entries(togMap).forEach(([id, g]) => {
    const el = document.getElementById(id);
    if (el) el.onchange = () => { g.visible = el.checked; };
  });
  const togGlb = document.getElementById('tog-glb-assets');
  if (togGlb) togGlb.onchange = () => salvoAssets.setUseGlb(togGlb.checked);
  const togMetric = document.getElementById('tog-metric-scale');
  if (togMetric) togMetric.onchange = () => salvoAssets.setScaleMode(togMetric.checked ? 'metric' : 'tactical');

  const playBtn = document.getElementById('btn-play');
  const togglePlay = () => {
    if (liveSession) {
      livePaused = !livePaused;
      playBtn.textContent = livePaused ? '▶ Resume' : '⏸ Pause';
      playBtn.classList.toggle('active', !livePaused);
      void controlLiveSession(livePaused ? 'pause' : 'resume', playSpeed);
      return;
    }
    playing = !playing;
    playBtn.textContent = playing ? '⏸ Pause' : '▶ Play';
    playBtn.classList.toggle('active', playing);
  };
  playBtn.onclick = togglePlay;
  document.getElementById('btn-live-toggle').onclick = () => {
    startLiveSession().catch((err) => {
      statusEl.textContent = `Live error: ${err.message}`;
    });
  };
  document.getElementById('btn-live-holdfire').onclick = () => {
    if (!liveSession) return;
    if (liveSession.holdFire) void sendLiveCommand('CLEAR_HOLD_FIRE', {});
    else void sendLiveCommand('HOLD_FIRE_ZONE', { enabled: true });
  };
  document.getElementById('btn-export-ledger').onclick = () => {
    exportLiveWorldLedger().catch((err) => {
      statusEl.textContent = `Ledger export error: ${err.message}`;
    });
  };
  document.getElementById('time-slider').oninput = (e) => {
    if (liveSession) return;
    playing = false;
    playBtn.textContent = '▶ Play';
    playBtn.classList.remove('active');
    simTime = Number(e.target.value);
    updateAtTime(simTime);
  };
  document.getElementById('speed-select').onchange = (e) => {
    playSpeed = Number(e.target.value) || 1;
    if (liveSession) void controlLiveSession('speed', playSpeed);
  };
  document.querySelectorAll('#dock button[data-cam]').forEach((b) => { b.onclick = () => moveCamera(b.dataset.cam); });
  document.querySelectorAll('#dock button[data-sky-preset]').forEach((b) => {
    b.onclick = () => {
      const preset = b.dataset.skyPreset || 'day';
      document.querySelectorAll('#dock button[data-sky-preset]').forEach((x) => x.classList.toggle('active', x === b));
      const applied = setSkyPreset(preset);
      const nf = applied?.nightFactor ?? 0;
      buildingsHandle?.setNightFactor?.(nf);
      urbanPropsHandle?.setNightFactor?.(nf);
      trafficFlowHandle?.setNightFactor?.(nf);
    };
  });
  const togGtao = document.getElementById('tog-gtao');
  if (togGtao) togGtao.onchange = () => composer.setAoEnabled(togGtao.checked);

  document.querySelectorAll('#dock button[data-bld-mode]').forEach((b) => {
    b.onclick = () => {
      buildingColorMode = Number(b.dataset.bldMode) || 0;
      document.querySelectorAll('#dock button[data-bld-mode]').forEach((x) => x.classList.toggle('active', x === b));
      buildingsHandle?.setColorMode(buildingColorMode);
    };
  });
  document.querySelectorAll('#dock button[data-quality]').forEach((b) => {
    b.onclick = () => {
      const q = b.dataset.quality || 'high';
      document.querySelectorAll('#dock button[data-quality]').forEach((x) => x.classList.toggle('active', x === b));
      setQualityPreset(q, composer);
    };
  });

  document.getElementById('btn-view-operator').onclick = async () => {
    if (liveSession) await stopLiveSession();
    if (!currentEp || activeViewScope === 'operator') return;
    activeViewScope = 'operator';
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'operator');
    window.history.replaceState({}, '', url.toString());
    await loadBundle(currentEp, false);
  };
  document.getElementById('btn-view-debrief').onclick = async () => {
    if (liveSession) await stopLiveSession();
    if (!currentEp || activeViewScope === 'debrief') return;
    activeViewScope = 'debrief';
    const url = new URL(window.location.href);
    url.searchParams.set('view', 'debrief');
    window.history.replaceState({}, '', url.toString());
    await loadBundle(currentEp, false);
  };

  document.getElementById('run-switcher').onchange = async (e) => {
    if (liveSession) await stopLiveSession();
    const url = new URL(window.location.href);
    url.searchParams.set('run', e.target.value);
    window.history.replaceState({}, '', url.toString());
    overlayEl.classList.remove('hidden');
    await loadBundle(await resolveEndpoint(stageEl), false);
  };

  document.getElementById('btn-whatif-run').onclick = async () => {
    if (!replay) return;
    if (liveSession) await stopLiveSession();
    const st = document.getElementById('wi-status');
    const btn = document.getElementById('btn-whatif-run');
    btn.disabled = true;
    st.textContent = 'Running Salvo What-If…';
    try {
      const base = replay.sourceDraft ? JSON.parse(JSON.stringify(replay.sourceDraft)) : { environmentId: replay.environmentId };
      base.raid = {
        ...(base.raid || {}),
        decoys: Number(document.getElementById('wi-decoys').value),
        uavs: Number(document.getElementById('wi-uavs').value),
        cruiseMissiles: Number(document.getElementById('wi-cruise').value),
        ballisticMissiles: Number(document.getElementById('wi-ballistic').value),
      };
      base.visibilityKm = Number(document.getElementById('wi-vis').value);
      base.seed = Number(document.getElementById('wi-seed').value);
      const res = await apiFetch('/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(base) });
      const created = await res.json();
      if (!res.ok) throw new Error(created.error || `HTTP ${res.status}`);
      const url = new URL(window.location.href);
      url.searchParams.set('run', created.jobId);
      window.history.replaceState({}, '', url.toString());
      await loadBundle(await resolveEndpoint(stageEl), false);
      st.textContent = `Completed (${created.jobId.slice(-6)}) in ${replay.elapsedS}s`;
    } catch (err) {
      st.textContent = `Error: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  };

  window.addEventListener('keydown', (e) => {
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target?.tagName)) return;
    const k = e.key.toLowerCase();
    freeFly.handleKeyDown(k);
    if (k === ' ') { e.preventDefault(); togglePlay(); }
    if (k === 'h') toggleHud();
    if (k === '1') moveCamera('overview');
    if (k === '2') moveCamera('top');
    if (k === '3') moveCamera('hub');
    if (k === '4') moveCamera('ingress');
  });
  window.addEventListener('keyup', (e) => freeFly.handleKeyUp(e.key));
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);
  });

  const activeMinimap = createActiveZoneMinimap({
    title: 'Active Zone',
    onFocusEnu(east, north) {
      const offset = camera.position.clone().sub(controls.target);
      controls.target.set(east, controls.target.y, -north);
      camera.position.copy(controls.target).add(offset);
      controls.update();
    },
  });
  const togMinimap = document.getElementById('tog-minimap');
  if (togMinimap) {
    togMinimap.onchange = () => {
      activeMinimap.el.style.display = togMinimap.checked ? '' : 'none';
    };
  }
  const clock = new THREE.Clock();
  let lastMinimapDraw = 0;
  function animate(now = performance.now()) {
    requestAnimationFrame(animate);
    const dt = Math.min(clock.getDelta(), 0.1);
    if (coastalWater) coastalWater.update(now * 0.001);
    freeFly.step(dt);
    if (playing && replay && !liveSession) {
      simTime += dt * playSpeed * 3.5;
      if (simTime > maxTime) simTime = 0;
      updateAtTime(simTime);
    }
    if (
      replay &&
      !document.body.classList.contains('hud-hidden') &&
      activeMinimap.el.style.display !== 'none' &&
      now - lastMinimapDraw >= 100
    ) {
      lastMinimapDraw = now;
      const sites = [
        ...(replay.assets || []).map((a) => ({ east: a.enu[0], north: a.enu[1], color: '#f472b6' })),
        ...(replay.sensors || []).map((s) => ({ east: s.enu[0], north: s.enu[1], color: '#38bdf8' })),
      ];
      const actors = [];
      for (const ca of civilActors) {
        if (ca.group?.position) {
          actors.push({ east: ca.group.position.x, north: -ca.group.position.z, color: '#fbbf24' });
        }
      }
      if (liveSession) {
        for (const m of obsDotPool) {
          if (m.visible && m.position) {
            actors.push({ east: m.position.x, north: -m.position.z, color: '#38bdf8' });
          }
        }
      } else if (groups.truth.visible) {
        for (const ta of threatActors) {
          if (ta.mesh?.visible && ta.mesh.position) {
            actors.push({ east: ta.mesh.position.x, north: -ta.mesh.position.z, color: '#ef4444' });
          }
        }
      }
      activeMinimap.update({
        boundsEnu: replay.viewerContext?.boundsEnu,
        sites,
        actors,
        cameraEnu: [camera.position.x, -camera.position.z],
      });
    }
    const wallSec = now * 0.001;
    hazardSmoke.updateAtSimTime(wallSec);
    if (trafficFlowHandle) trafficFlowHandle.update(wallSec);
    salvoAssets.updateVehicleFx(wallSec);
    tiles3dController.update(camera, renderer);
    controls.update();
    composer.render();
  }
  animate();

  try {
    const [ep] = await Promise.all([
      resolveEndpoint(stageEl),
      salvoAssets.preloadRoles([
        'ballistic_missile',
        'cruise_missile',
        'one_way_uav',
        'decoy',
        'interceptor',
        'tier1_sam',
        'tier2_shorad',
        'tier3_point_defense',
        'radar',
        'eo_ir',
        'acoustic',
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
      const st = salvoAssets.getStats();
      glbBadge.textContent = st.loadedRoles > 0
        ? `(${st.loadedRoles} GLB · ${st.loadedTrellis} TRELLIS)`
        : '(fallback)';
    }
    await loadBundle(ep, true);
  } catch (err) {
    stageEl.textContent = `Error: ${err.message}`;
    stageEl.style.color = '#f87171';
    console.error(err);
  }
}

main();
