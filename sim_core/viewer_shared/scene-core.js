import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const WGS84_A = 6378137;
const WGS84_E2 = 6.6943799901413165e-3;
export const DEG2RAD = Math.PI / 180;

const terrainGeoDeltaCache = new WeakMap();

/** Convert local ENU [east, north, up] to Three.js [east, up, -north]. */
export function enuToThree(p) {
  return new THREE.Vector3(p[0], p[2], -p[1]);
}

/** Invert Three.js [east, up, south] coordinates back to [lonDeg, latDeg]. */
export function threeToLonLat(origin, east, up, south) {
  const lng = origin[0] * DEG2RAD;
  const lat = origin[1] * DEG2RAD;
  const height = origin[2];
  const sin = Math.sin(lat);
  const cos = Math.cos(lat);
  const prime = WGS84_A / Math.sqrt(1 - WGS84_E2 * sin * sin);
  const along = (prime + height) * cos + up * cos + south * sin;
  const x = along * Math.cos(lng) - east * Math.sin(lng);
  const y = along * Math.sin(lng) + east * Math.cos(lng);
  const z = (prime * (1 - WGS84_E2) + height + up) * sin - south * cos;
  const dist = Math.hypot(x, y);
  let angle = Math.atan2(z, dist * (1 - WGS84_E2));
  for (let i = 0; i < 5; i++) {
    const s = Math.sin(angle);
    angle = Math.atan2(z + WGS84_E2 * WGS84_A * s / Math.sqrt(1 - WGS84_E2 * s * s), dist);
  }
  return [Math.atan2(y, x) / DEG2RAD, angle / DEG2RAD];
}

/** Dispose all geometries, materials, and textures owned by a group. */
export function disposeGroup(group) {
  const texSlots = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'alphaMap'];
  group.traverse((obj) => {
    if (obj.geometry && !obj.userData?.sharedGeometry) obj.geometry.dispose();
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        for (const slot of texSlots) {
          const tex = m[slot];
          if (tex && !tex.userData?.shared) {
            if (typeof tex.image?.close === 'function') {
              try { tex.image.close(); } catch {}
            }
            tex.dispose();
          }
        }
        m.dispose();
      }
    }
  });
  group.clear();
}

const SKY_PRESETS = {
  dusk: {
    zenith: new THREE.Color(0x06101b),
    horizon: new THREE.Color(0x1b3347),
    glow: new THREE.Color(0xd97b43),
    clear: 0x081016,
  },
  day: {
    zenith: new THREE.Color(0x1f4b78),
    horizon: new THREE.Color(0x8bb6d6),
    glow: new THREE.Color(0xfff1d0),
    clear: 0x162a3d,
  },
  night: {
    zenith: new THREE.Color(0x02060c),
    horizon: new THREE.Color(0x0c1926),
    glow: new THREE.Color(0x284e70),
    clear: 0x050a10,
  },
};

function createSkyDome(radius, sunDir) {
  const uniforms = {
    uZenith: { value: SKY_PRESETS.dusk.zenith.clone() },
    uHorizon: { value: SKY_PRESETS.dusk.horizon.clone() },
    uGlow: { value: SKY_PRESETS.dusk.glow.clone() },
    uSunDir: { value: sunDir.clone().normalize() },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: /* glsl */ `
      varying vec3 vWorldDir;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGlow;
      uniform vec3 uSunDir;
      varying vec3 vWorldDir;
      void main() {
        vec3 d = normalize(vWorldDir);
        float h = clamp(d.y * 0.5 + 0.5, 0.0, 1.0);
        float up = smoothstep(0.45, 0.92, h);
        vec3 col = mix(uHorizon, uZenith, up);
        float sunAmt = pow(max(dot(d, normalize(uSunDir)), 0.0), 14.0);
        float horizonBand = pow(1.0 - abs(d.y), 5.0);
        col += uGlow * (sunAmt * 0.28 + horizonBand * 0.16);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 32, 20), mat);
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;
  return { mesh, uniforms };
}

/**
 * Initialize a shared Three.js renderer, scene, sky dome, shadow-casting sun,
 * OrbitControls, and shadow frustum helper for EMAD simulation workbenches.
 */
export function createSimRendererScene(container, opts = {}) {
  const clearColor = opts.clearColor ?? 0x081016;
  const fogDensity = opts.fogDensity ?? 0.000042;
  const far = opts.far ?? 70000;
  const maxPixelRatio = opts.maxPixelRatio ?? 1.5;

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setClearColor(clearColor);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(clearColor, fogDensity);

  const camera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 2, far);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.495;

  scene.add(new THREE.HemisphereLight(0xd9ecff, 0x3b352a, 1.45));
  const sun = new THREE.DirectionalLight(0xfff4df, 1.75);
  const sunPos = opts.sunPosition ?? [2500, 6200, 1800];
  sun.position.set(sunPos[0], sunPos[1], sunPos[2]);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.02;
  scene.add(sun);
  scene.add(sun.target);

  const sky = createSkyDome(far * 0.72, sun.position);
  scene.add(sky.mesh);

  function setSkyPreset(name = 'dusk') {
    const p = SKY_PRESETS[name] ?? SKY_PRESETS.dusk;
    sky.uniforms.uZenith.value.copy(p.zenith);
    sky.uniforms.uHorizon.value.copy(p.horizon);
    sky.uniforms.uGlow.value.copy(p.glow);
    renderer.setClearColor(p.clear);
    if (scene.fog) scene.fog.color.setHex(p.clear);
  }

  function fitSunShadow(box) {
    if (!box || box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const radius = Math.max(800, Math.hypot(size.x, size.z) * 0.55);
    const offset = new THREE.Vector3(sunPos[0], sunPos[1], sunPos[2]).normalize().multiplyScalar(radius * 2.2);
    sun.position.copy(center).add(offset);
    sun.target.position.copy(center);
    sun.target.updateMatrixWorld();
    const cam = sun.shadow.camera;
    cam.left = -radius;
    cam.right = radius;
    cam.top = radius;
    cam.bottom = -radius;
    cam.near = Math.max(10, radius * 0.1);
    cam.far = radius * 5.0;
    cam.updateProjectionMatrix();
    sky.mesh.position.copy(center);
    sky.uniforms.uSunDir.value.copy(offset).normalize();
  }

  return { renderer, scene, camera, controls, sun, skyDome: sky.mesh, setSkyPreset, fitSunShadow };
}

/**
 * Load a verified GLB terrain or build a fallback heightfield mesh into `terrainGroup`.
 */
export async function loadTerrainObject({ hasGlb, glbUrl, loadGlbAuth, fallbackTerrainGrid, terrainGroup, onStatus }) {
  let terrainObject = null;
  if (hasGlb) {
    onStatus?.('Loading verified EMAD terrain GLB…');
    const gltf = await loadGlbAuth(glbUrl);
    terrainObject = gltf.scene;
    terrainObject.traverse((o) => {
      if (o.isMesh) {
        if (o.material) {
          const prevMats = Array.isArray(o.material) ? o.material : [o.material];
          for (const pm of prevMats) pm?.dispose?.();
        }
        o.material = new THREE.MeshStandardMaterial({ color: 0x6f6858, roughness: 0.92, metalness: 0.05 });
        o.receiveShadow = true;
      }
    });
    terrainGroup.add(terrainObject);
  } else if (fallbackTerrainGrid) {
    const grid = fallbackTerrainGrid;
    const geom = new THREE.BufferGeometry();
    const verts = new Float32Array(grid.nx * grid.ny * 3);
    let ptr = 0;
    for (let j = 0; j < grid.ny; j++) {
      const n = grid.northMin + (j / (grid.ny - 1)) * (grid.northMax - grid.northMin);
      for (let i = 0; i < grid.nx; i++) {
        const e = grid.eastMin + (i / (grid.nx - 1)) * (grid.eastMax - grid.eastMin);
        verts[ptr++] = e;
        verts[ptr++] = grid.up[j * grid.nx + i];
        verts[ptr++] = -n;
      }
    }
    const indices = [];
    for (let j = 0; j < grid.ny - 1; j++) {
      for (let i = 0; i < grid.nx - 1; i++) {
        const a = j * grid.nx + i;
        const b = a + 1;
        const c = a + grid.nx;
        const d = c + 1;
        indices.push(a, b, c, b, d, c);
      }
    }
    geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    geom.setIndex(indices);
    geom.computeVertexNormals();
    terrainObject = new THREE.Mesh(
      geom,
      new THREE.MeshStandardMaterial({ color: 0x5c685e, roughness: 0.9, metalness: 0.05, side: THREE.DoubleSide })
    );
    terrainObject.receiveShadow = true;
    terrainGroup.add(terrainObject);
  }

  const box = new THREE.Box3().setFromObject(terrainGroup);
  const sceneCenter = box.getCenter(new THREE.Vector3());
  const sceneSize = Math.max(1500, box.getSize(new THREE.Vector3()).length());
  const terrainMinY = box.min.y;
  return { terrainObject, box, sceneCenter, sceneSize, terrainMinY };
}

/**
 * Cache WGS84 delta lon/lat UVs once per terrain BufferGeometry and drape imagery
 * without cloning terrain geometry or using pixelated NearestFilter.
 */
export async function drapeImageryOnTerrain(terrainObject, imgData, origin, targetGroup, renderer) {
  if (!terrainObject || !imgData?.texture || !imgData?.bounds || !Array.isArray(origin)) return false;
  const rawBytes = Uint8Array.from(atob(imgData.texture), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([rawBytes], { type: 'image/png' }), { imageOrientation: 'flipY' });

  const [west, south, east, north] = imgData.bounds;
  const spanLon = Math.max(east - west, 1e-9);
  const spanLat = Math.max(north - south, 1e-9);

  terrainObject.traverse((o) => {
    if (!o.isMesh) return;
    const geom = o.geometry;
    if (!terrainGeoDeltaCache.has(geom) || !geom.getAttribute('uv')) {
      const pos = geom.getAttribute('position');
      const delta = new Float32Array(pos.count * 2);
      for (let i = 0; i < pos.count; i++) {
        const [lon, lat] = threeToLonLat(origin, pos.getX(i), pos.getY(i), pos.getZ(i));
        delta[2 * i] = lon - origin[0];
        delta[2 * i + 1] = lat - origin[1];
      }
      terrainGeoDeltaCache.set(geom, delta);
      geom.setAttribute('uv', new THREE.BufferAttribute(delta, 2));
    }
  });

  const texture = new THREE.Texture(bitmap);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  if (renderer?.capabilities?.getMaxAnisotropy) {
    texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  }
  texture.repeat.set(1 / spanLon, 1 / spanLat);
  texture.offset.set((origin[0] - west) / spanLon, (origin[1] - south) / spanLat);
  texture.needsUpdate = true;

  const mat = new THREE.MeshBasicMaterial({
    map: texture,
    alphaTest: 0.4,
    transparent: true,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  terrainObject.traverse((o) => {
    if (!o.isMesh) return;
    const mesh = new THREE.Mesh(o.geometry, mat);
    mesh.userData.sharedGeometry = true;
    mesh.renderOrder = 1;
    targetGroup.add(mesh);
  });
  return true;
}

/**
 * Create an animated coastal water plane for environments with maritime/GEBCO extent.
 */
export function buildCoastalWater(boundsEnu, seaLevelY = -0.3) {
  if (!boundsEnu) return null;
  const [eMin, nMin, eMax, nMax] = [
    boundsEnu.eastMin ?? boundsEnu[0] ?? -5000,
    boundsEnu.northMin ?? boundsEnu[1] ?? -5000,
    boundsEnu.eastMax ?? boundsEnu[2] ?? 5000,
    boundsEnu.northMax ?? boundsEnu[3] ?? 5000,
  ];
  const width = Math.max(100, eMax - eMin);
  const depth = Math.max(100, nMax - nMin);
  const geom = new THREE.PlaneGeometry(width, depth, 1, 1);
  geom.rotateX(-Math.PI / 2);

  const uniforms = { uTime: { value: 0 } };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec3 vWorldPos;
      void main() {
        float w1 = sin(vWorldPos.x * 0.025 + uTime * 0.9) * cos(vWorldPos.z * 0.022 - uTime * 0.7);
        float w2 = sin((vWorldPos.x + vWorldPos.z) * 0.055 - uTime * 1.4);
        float shimmer = smoothstep(0.45, 0.98, 0.5 + 0.3 * w1 + 0.2 * w2);
        vec3 deep = vec3(0.04, 0.16, 0.26);
        vec3 crest = vec3(0.14, 0.42, 0.58);
        vec3 col = mix(deep, crest, shimmer * 0.45);
        gl_FragColor = vec4(col, 0.62);
      }
    `,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.set((eMin + eMax) * 0.5, seaLevelY, -(nMin + nMax) * 0.5);
  mesh.renderOrder = 0;
  return {
    mesh,
    update(timeSec) {
      uniforms.uTime.value = timeSec;
    },
  };
}

/** Create smooth cubic-eased camera fly-to controller. */
export function createCameraAnimator(camera, controls) {
  let active = null;
  return {
    flyTo(endPos, endTarget, dur = 0.55) {
      active = {
        startPos: camera.position.clone(),
        endPos: endPos.clone(),
        startTarget: controls.target.clone(),
        endTarget: endTarget.clone(),
        t: 0,
        dur: Math.max(0.05, dur),
      };
    },
    cancel() {
      active = null;
    },
    step(dtWall) {
      if (!active) return false;
      active.t += dtWall;
      const u = Math.min(1, active.t / active.dur);
      const ease = 1 - Math.pow(1 - u, 3);
      camera.position.lerpVectors(active.startPos, active.endPos, ease);
      controls.target.lerpVectors(active.startTarget, active.endTarget, ease);
      if (u >= 1) active = null;
      return true;
    },
  };
}

/** Attach camera-relative WASD + Q/E free-fly movement step. */
export function attachFreeFlyControls(camera, controls, opts = {}) {
  const keysHeld = new Set();
  const fwd = new THREE.Vector3();
  const right = new THREE.Vector3();
  const upAxis = new THREE.Vector3(0, 1, 0);
  const delta = new THREE.Vector3();
  const minSpeed = opts.minSpeed ?? 450;
  const distFactor = opts.distFactor ?? 0.45;
  const verticalScale = opts.verticalScale ?? 1.0;

  return {
    keysHeld,
    handleKeyDown(key) {
      const k = key.toLowerCase();
      if ('wasdqe'.includes(k) && k.length === 1) {
        keysHeld.add(k);
        opts.onFlyStart?.();
        return true;
      }
      return false;
    },
    handleKeyUp(key) {
      keysHeld.delete(key.toLowerCase());
    },
    step(dtWall) {
      if (keysHeld.size === 0) return false;
      const speed = Math.max(minSpeed, camera.position.distanceTo(controls.target) * distFactor) * dtWall;
      camera.getWorldDirection(fwd);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-6) fwd.normalize();
      right.crossVectors(fwd, upAxis).normalize();
      delta.set(0, 0, 0);
      if (keysHeld.has('w')) delta.addScaledVector(fwd, speed);
      if (keysHeld.has('s')) delta.addScaledVector(fwd, -speed);
      if (keysHeld.has('d')) delta.addScaledVector(right, speed);
      if (keysHeld.has('a')) delta.addScaledVector(right, -speed);
      if (keysHeld.has('e')) delta.y += speed * verticalScale;
      if (keysHeld.has('q')) delta.y -= speed * verticalScale;
      camera.position.add(delta);
      controls.target.add(delta);
      return true;
    },
  };
}
