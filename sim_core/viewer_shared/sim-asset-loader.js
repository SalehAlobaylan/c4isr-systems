/**
 * Shared offline SHA-256-verified Three.js GLB Asset Registry for EMAD 3D workbenches
 * (sim/, sensor_coverage/, salvo_defense/).
 *
 * - Zero external CDN requests: loads strictly from `${apiBase}/assets/catalog`
 *   and `${apiBase}/assets/${role}.glb`.
 * - Enforces visual-only separation: never alters trajectories, LOS, or scoring.
 * - Supports live Tactical Scale <-> 1:1 True Metric Scale toggling and instant
 *   fallback to procedural geometry if any GLB is absent or disabled.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

async function sha256Hex(arrayBuffer) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', arrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function cloneMaterialSafe(mat) {
  const cloned = mat.clone();
  for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap']) {
    if (cloned[key] && cloned[key].isTexture) {
      const t = cloned[key].clone();
      t.needsUpdate = true;
      cloned[key] = t;
    }
  }
  return cloned;
}

function cloneTemplateGroup(templateRoot, opts = {}) {
  const { accentColor = null, tintTargets = [], ghost = false, preview = false } = opts;
  const targetSet = new Set(tintTargets || []);
  const root = templateRoot.clone(true);

  root.traverse((obj) => {
    if (!obj.isMesh) return;
    if (obj.geometry) obj.geometry = obj.geometry.clone();
    if (!ghost && !preview) {
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
    if (!obj.material) return;

    const applyMat = (orig) => {
      const m = cloneMaterialSafe(orig);
      const name = String(orig.name || '');
      // Calibrate PBR response so GLB hulls catch the live sky PMREM IBL cleanly
      if (m.isMeshStandardMaterial || m.isMeshPhysicalMaterial) {
        m.envMapIntensity = ghost ? 0.4 : 1.15;
        if (!m.roughnessMap && Number.isFinite(m.roughness)) {
          m.roughness = THREE.MathUtils.clamp(m.roughness, 0.24, 0.84);
        }
        if (!m.metalnessMap && Number.isFinite(m.metalness) && m.metalness < 0.05) {
          m.metalness = 0.14;
        }
      }
      if (ghost) {
        if (m.color) m.color.setHex(0x64748b);
        if (m.emissive) {
          m.emissive.setHex(0x1e293b);
          m.emissiveIntensity = 0.2;
        }
        m.transparent = true;
        m.opacity = 0.44;
      } else if (preview) {
        if (m.color) m.color.setHex(targetSet.has(name) ? 0x34d399 : 0x065f46);
        if (m.emissive) {
          m.emissive.setHex(0x34d399);
          m.emissiveIntensity = 0.45;
        }
      } else if (accentColor != null && targetSet.has(name)) {
        if (m.color) m.color.setHex(accentColor);
        if (m.emissive) {
          m.emissive.setHex(accentColor);
          m.emissiveIntensity = 0.85;
        }
      }
      return m;
    };

    obj.material = Array.isArray(obj.material) ? obj.material.map(applyMat) : applyMat(obj.material);
  });
  return root;
}

/** Attach lightweight aviation nav/strobe lights or rocket-motor exhaust cone to hero GLBs. */
function attachVehicleFx(glbNode, role) {
  const fx = { strobes: [], exhausts: [] };
  if (!glbNode) return fx;
  const box = new THREE.Box3().setFromObject(glbNode);
  if (box.isEmpty()) return fx;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const r = String(role || '').toLowerCase();

  if (r.includes('airliner') || r.includes('uav') || r.includes('cruise')) {
    const dotR = Math.max(0.18, Math.min(size.x, size.z) * 0.045);
    const mkDot = (col, x, y, z) => {
      const m = new THREE.Mesh(
        new THREE.SphereGeometry(dotR, 8, 6),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.95, depthWrite: false }),
      );
      m.position.set(x, y, z);
      m.userData.skipGtao = true;
      glbNode.add(m);
      return m;
    };
    const spanX = Math.max(size.x * 0.48, 0.5);
    mkDot(0xff3344, center.x - spanX, center.y, center.z);
    mkDot(0x22ee66, center.x + spanX, center.y, center.z);
    const strobe = mkDot(0xffffff, center.x, box.max.y + dotR * 0.6, center.z);
    fx.strobes.push(strobe);
  }

  if (r.includes('interceptor') || r.includes('ballistic') || r.includes('missile')) {
    const flameLen = Math.max(1.2, Math.max(size.x, size.y, size.z) * 0.72);
    const flameRad = Math.max(0.22, Math.min(size.x, size.y) * 0.24);
    const coneGeom = new THREE.ConeGeometry(flameRad, flameLen, 10, 1, true);
    coneGeom.rotateX(Math.PI / 2);
    const coneMat = new THREE.MeshBasicMaterial({
      color: 0xffb347,
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const flame = new THREE.Mesh(coneGeom, coneMat);
    flame.position.set(center.x, center.y, box.min.z - flameLen * 0.45);
    flame.userData.skipGtao = true;
    glbNode.add(flame);
    fx.exhausts.push(flame);
  }
  return fx;
}

export class SimAssetRegistry {
  constructor({ apiBase, getHeaders = () => ({}) }) {
    this.apiBase = String(apiBase || '/api').replace(/\/+$/, '');
    this.getHeaders = getHeaders;
    this.catalog = null;
    this.templates = new Map();
    this.pending = new Map();
    this.instances = new Set();
    this.instancedGroups = new Set();
    this.useGlb = true;
    this.scaleMode = 'tactical'; // 'tactical' | 'metric'
    this._initPromise = null;
    this._loaderManager = new THREE.LoadingManager();
    this._loaderManager.setURLModifier((url) => {
      if (!url.startsWith('data:') && !url.startsWith('blob:')) {
        throw new Error(`External model resource blocked: ${url}`);
      }
      return url;
    });
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      try {
        const res = await fetch(`${this.apiBase}/assets/catalog`, {
          headers: this.getHeaders(),
          cache: 'no-store',
        });
        if (!res.ok) return null;
        const doc = await res.json();
        if (doc && doc.schema === 'emad.sim-asset-catalog.v1' && doc.assets) {
          this.catalog = doc;
          return doc;
        }
      } catch {
        // Offline / catalog unavailable: gracefully fall back to procedural models
      }
      return null;
    })();
    return this._initPromise;
  }

  hasRole(role) {
    return Boolean(this.catalog?.assets?.[role] && this.templates.has(role));
  }

  getEntry(role) {
    return this.catalog?.assets?.[role] || null;
  }

  getStats() {
    const entries = Object.values(this.catalog?.assets || {});
    const totalCatalogRoles = entries.length;
    const loadedRoles = this.templates.size;
    let loadedTrellis = 0;
    for (const role of this.templates.keys()) {
      const entry = this.catalog?.assets?.[role];
      if (entry && String(entry.sourceOrigin || '').startsWith('trellis-local:')) {
        loadedTrellis += 1;
      }
    }
    return {
      catalogLoaded: Boolean(this.catalog && totalCatalogRoles > 0),
      totalCatalogRoles,
      loadedRoles,
      loadedTrellis,
    };
  }

  async loadRole(role) {
    await this.init();
    if (!this.catalog?.assets?.[role]) return null;
    if (this.templates.has(role)) return this.templates.get(role);
    if (this.pending.has(role)) return this.pending.get(role);

    const entry = this.catalog.assets[role];
    const p = (async () => {
      try {
        const res = await fetch(`${this.apiBase}/assets/${encodeURIComponent(role)}.glb`, {
          headers: this.getHeaders(),
          cache: 'no-store',
        });
        if (!res.ok) return null;
        const ab = await res.arrayBuffer();
        const actualSha = await sha256Hex(ab);
        if (actualSha && entry.sha256 && actualSha !== String(entry.sha256).toLowerCase()) {
          console.warn(`[sim-assets] SHA-256 mismatch for ${role}; falling back to procedural geometry.`);
          return null;
        }
        const loader = new GLTFLoader(this._loaderManager);
        const parsed = await loader.parseAsync(ab, '');
        this.templates.set(role, parsed.scene);
        return parsed.scene;
      } catch (err) {
        console.warn(`[sim-assets] Failed to load ${role}.glb:`, err);
        return null;
      } finally {
        this.pending.delete(role);
      }
    })();

    this.pending.set(role, p);
    return p;
  }

  async preloadRoles(roles) {
    await this.init();
    if (!this.catalog?.assets) return;
    await Promise.all(roles.map((r) => this.loadRole(r)));
  }

  _pruneDetached() {
    for (const grp of this.instances) {
      if (!grp.parent) this.instances.delete(grp);
    }
    for (const entry of this.instancedGroups) {
      if (!entry.group.parent) this.instancedGroups.delete(entry);
    }
  }

  _applyInstanceState(container) {
    const meta = container.userData._simAsset;
    if (!meta) return;
    const showGlb = Boolean(this.useGlb && meta.glbNode);
    if (meta.glbNode) {
      meta.glbNode.visible = showGlb;
      const s = this.scaleMode === 'metric' ? meta.metricScale : meta.tacticalScale;
      meta.glbNode.scale.setScalar(s);
    }
    if (meta.fallbackNode) {
      meta.fallbackNode.visible = !showGlb;
    }
  }

  _applyInstancedGroupScale(entry) {
    const s = this.scaleMode === 'metric' ? entry.metricScale : entry.tacticalScale;
    const dummy = new THREE.Object3D();
    for (const meshRecord of entry.meshes) {
      const { instancedMesh, transforms } = meshRecord;
      for (let i = 0; i < transforms.length; i++) {
        const tf = transforms[i];
        dummy.position.copy(tf.position);
        dummy.rotation.set(0, tf.yaw, 0);
        dummy.scale.setScalar(s * (tf.localScale || 1));
        dummy.updateMatrix();
        instancedMesh.setMatrixAt(i, dummy.matrix);
      }
      instancedMesh.instanceMatrix.needsUpdate = true;
    }
  }

  setUseGlb(enabled) {
    this.useGlb = Boolean(enabled);
    this._pruneDetached();
    for (const grp of this.instances) this._applyInstanceState(grp);
  }

  setScaleMode(mode) {
    this.scaleMode = mode === 'metric' ? 'metric' : 'tactical';
    this._pruneDetached();
    for (const grp of this.instances) this._applyInstanceState(grp);
    for (const entry of this.instancedGroups) this._applyInstancedGroupScale(entry);
  }

  /**
   * Builds a container THREE.Group holding the validated GLB (if loaded) and
   * the procedural fallback node so toggling GLB/scale works instantaneously.
   */
  instantiate(role, opts = {}) {
    const {
      fallbackNode = null,
      accentColor = null,
      ghost = false,
      preview = false,
      tacticalScaleOverride = null,
      metricScaleOverride = 1.0,
    } = opts;

    const container = new THREE.Group();
    const entry = this.getEntry(role);
    const tpl = this.templates.get(role);
    let glbNode = null;

    if (tpl && entry) {
      glbNode = cloneTemplateGroup(tpl, {
        accentColor,
        tintTargets: entry.tintTargets,
        ghost,
        preview,
      });
      container.add(glbNode);
    }
    if (fallbackNode) {
      container.add(fallbackNode);
    }

    const tacticalScale =
      tacticalScaleOverride != null
        ? tacticalScaleOverride
        : Number(entry?.tacticalScaleDefault || 1.0);

    const articulatedNodes = {};
    if (glbNode) {
      glbNode.traverse((child) => {
        const n = String(child.name || '').toLowerCase();
        if (!n) return;
        if (!articulatedNodes.dish && (n === 'dish' || n.includes('radar_dish') || n.endsWith('_dish'))) {
          articulatedNodes.dish = child;
        }
        if (!articulatedNodes.turret && (n === 'turret' || n.includes('turret'))) {
          articulatedNodes.turret = child;
        }
        if (!articulatedNodes.launcher_rack && (n === 'launcher_rack' || n.includes('launcher_rack') || n.includes('canister'))) {
          articulatedNodes.launcher_rack = child;
        }
        if (!articulatedNodes.rotor && (n === 'rotor' || n.includes('rotor'))) {
          articulatedNodes.rotor = child;
        }
      });
    }

    const vehicleFx = !ghost && !preview ? attachVehicleFx(glbNode, role) : { strobes: [], exhausts: [] };
    container.userData.articulatedNodes = articulatedNodes;
    container.userData._simAsset = {
      role,
      glbNode,
      fallbackNode,
      tacticalScale,
      metricScale: metricScaleOverride,
      tintTargets: Array.isArray(entry?.tintTargets) ? [...entry.tintTargets] : [],
      articulatedNodes,
      vehicleFx,
    };
    this._applyInstanceState(container);
    this.instances.add(container);
    return container;
  }

  /** Animate aviation double-flash strobes & rocket-motor afterburner flicker across all instances. */
  updateVehicleFx(timeSec) {
    const t = Number(timeSec) || 0;
    const cycle = t % 1.25;
    const strobeOn = (cycle < 0.08) || (cycle > 0.16 && cycle < 0.24);
    const flicker = 0.85 + Math.sin(t * 42.0) * 0.15;
    for (const grp of this.instances) {
      const fx = grp.userData?._simAsset?.vehicleFx;
      if (!fx) continue;
      for (const s of fx.strobes) s.visible = strobeOn;
      for (const e of fx.exhausts) {
        e.scale.set(1, 1, flicker);
        if (e.material) e.material.opacity = 0.62 + flicker * 0.24;
      }
    }
  }

  /**
   * Dynamically updates team/tier/detection accent color on an instantiated asset
   * (e.g., live interceptor tiers or sensor coverage probe detection transitions).
   */
  setAccentColor(container, colorHex) {
    const meta = container?.userData?._simAsset;
    if (!meta?.glbNode || !meta.tintTargets?.length || colorHex == null) return;
    const targetSet = new Set(meta.tintTargets);
    meta.glbNode.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (!targetSet.has(String(m.name || ''))) continue;
        if (m.color) m.color.setHex(colorHex);
        if (m.emissive) {
          m.emissive.setHex(colorHex);
          m.emissiveIntensity = 0.85;
        }
      }
    });
  }

  /**
   * Builds GPU-instanced municipal road barriers & traffic cones at blocked road
   * impact sites in O(1) draw calls regardless of instance count.
   */
  buildInstancedRoadBarriers(sites, opts = {}) {
    const {
      variant = 'municipal_barrier_clean',
      enuToThree = (p) => new THREE.Vector3(p[0], p[2], -p[1]),
      maxInstances = 80,
    } = opts;

    const root = new THREE.Group();
    if (!Array.isArray(sites) || sites.length === 0) return root;

    const capped = sites.slice(0, maxInstances);
    const barrierRole = this.templates.has(variant)
      ? variant
      : this.templates.has('municipal_barrier_clean')
        ? 'municipal_barrier_clean'
        : null;
    const coneRole = this.templates.has('traffic_cone') ? 'traffic_cone' : null;
    const barrierEntry = barrierRole ? this.getEntry(barrierRole) : null;

    const record = {
      group: root,
      tacticalScale: Number(barrierEntry?.tacticalScaleDefault || 3.5),
      metricScale: 1.0,
      meshes: [],
    };

    const addRoleInstanced = (role, transforms) => {
      const tpl = role ? this.templates.get(role) : null;
      if (!tpl || transforms.length === 0) return;
      tpl.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry) return;
        const geom = obj.geometry.clone();
        const mat = Array.isArray(obj.material)
          ? obj.material.map(cloneMaterialSafe)
          : cloneMaterialSafe(obj.material);
        const im = new THREE.InstancedMesh(geom, mat, transforms.length);
        im.frustumCulled = false;
        root.add(im);
        record.meshes.push({ instancedMesh: im, transforms });
      });
    };

    const barrierTransforms = [];
    const coneTransforms = [];
    capped.forEach((site, idx) => {
      const pos = enuToThree(site.enu);
      const yaw = Number.isFinite(site.yaw) ? site.yaw : (idx * 1.17) % (Math.PI * 2);
      barrierTransforms.push({ position: pos, yaw, localScale: 1.0 });

      const sideX = Math.cos(yaw) * 1.65;
      const sideZ = -Math.sin(yaw) * 1.65;
      coneTransforms.push({
        position: new THREE.Vector3(pos.x + sideX, pos.y, pos.z + sideZ),
        yaw,
        localScale: 1.15,
      });
      coneTransforms.push({
        position: new THREE.Vector3(pos.x - sideX, pos.y, pos.z - sideZ),
        yaw,
        localScale: 1.15,
      });
    });

    if (barrierRole) {
      addRoleInstanced(barrierRole, barrierTransforms);
      if (coneRole) addRoleInstanced(coneRole, coneTransforms);
      this._applyInstancedGroupScale(record);
      this.instancedGroups.add(record);
    } else {
      // Procedural fallback instanced barriers if catalog was unavailable
      const geom = new THREE.BoxGeometry(2.0, 1.05, 0.55);
      geom.translate(0, 0.525, 0);
      const mat = new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.65 });
      const im = new THREE.InstancedMesh(geom, mat, barrierTransforms.length);
      im.frustumCulled = false;
      root.add(im);
      record.meshes.push({ instancedMesh: im, transforms: barrierTransforms });
      this._applyInstancedGroupScale(record);
      this.instancedGroups.add(record);
    }
    return root;
  }

  /**
   * Builds GPU-instanced 3D debris obstruction clusters (debris_marker.glb) at
   * hazardous ground/road impact coordinates in O(1) draw calls.
   */
  buildInstancedDebrisClusters(sites, opts = {}) {
    const {
      enuToThree = (p) => new THREE.Vector3(p[0], p[2], -p[1]),
      maxInstances = 96,
    } = opts;

    const root = new THREE.Group();
    if (!Array.isArray(sites) || sites.length === 0) return root;
    const tpl = this.templates.get('debris_marker');
    const entry = this.getEntry('debris_marker');
    if (!tpl || !entry) return root;

    const capped = sites.slice(0, maxInstances);
    const transforms = capped.map((site, idx) => ({
      position: enuToThree(site.enu),
      yaw: Number.isFinite(site.yaw) ? site.yaw : (idx * 2.39996) % (Math.PI * 2),
      localScale: Number.isFinite(site.scale) ? site.scale : 0.85 + ((idx % 4) * 0.14),
    }));

    const record = {
      group: root,
      tacticalScale: Number(entry.tacticalScaleDefault || 3.0),
      metricScale: 1.0,
      meshes: [],
    };
    tpl.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry) return;
      const geom = obj.geometry.clone();
      const mat = Array.isArray(obj.material)
        ? obj.material.map(cloneMaterialSafe)
        : cloneMaterialSafe(obj.material);
      const im = new THREE.InstancedMesh(geom, mat, transforms.length);
      im.frustumCulled = false;
      root.add(im);
      record.meshes.push({ instancedMesh: im, transforms });
    });
    if (record.meshes.length > 0) {
      this._applyInstancedGroupScale(record);
      this.instancedGroups.add(record);
    }
    return root;
  }
}
