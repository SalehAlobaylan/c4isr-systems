import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const WGS84_A = 6378137;
const WGS84_E2 = 6.6943799901413165e-3;
export const DEG2RAD = Math.PI / 180;

const terrainGeoDeltaCache = new WeakMap();

/** Shared terrain grading & aerial-perspective uniforms synced with active sky preset. */
const activeTerrainGrade = {
  uDesat: { value: 0.14 },
  uBrightness: { value: 0.92 },
  uContrast: { value: 1.08 },
  uTint: { value: new THREE.Color(0xffffff) },
  uCenter: { value: new THREE.Vector2(0, 0) },
  uHalfExtents: { value: new THREE.Vector2(2500, 2500) },
  uFadeStart: { value: 3800 },
  uFadeEnd: { value: 5600 },
  uSkirtColor: { value: new THREE.Color(0xbcb3a3) },
  uHorizonColor: { value: new THREE.Color(0xc5d3de) },
  uSunDir: { value: new THREE.Vector3(0.45, 0.72, 0.52).normalize() },
  uHillshadeStrength: { value: 0.28 },
  uHazeDensity: { value: 0.000042 },
};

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

/**
 * Physically inspired Rayleigh/Mie atmosphere presets coupled across sky dome,
 * directional sun, hemisphere bounce, aerial perspective haze, horizon skirt,
 * terrain grading, and building night illumination.
 */
const SKY_PRESETS = {
  day: {
    zenith: new THREE.Color(0x285a8f),
    horizon: new THREE.Color(0xc8d7e3),
    groundHaze: new THREE.Color(0xc2b8a8),
    sunTint: new THREE.Color(0xfff4df),
    clear: 0xc5d3de,
    fogDensity: 0.000036,
    hazeDensity: 0.000048,
    rayleighScale: 1.0,
    mieScale: 0.28,
    hemiSky: 0xd9ecff,
    hemiGround: 0x7b6e5a,
    hemiIntensity: 0.86,
    sunColor: 0xfff3de,
    sunIntensity: 1.72,
    sunDir: [2800, 3400, 2100],
    exposure: 1.0,
    envIntensity: 0.72,
    terrainDesat: 0.10,
    terrainBrightness: 0.90,
    terrainContrast: 1.08,
    terrainTint: 0xffffff,
    hillshadeStrength: 0.30,
    skirtColor: 0xbcb3a3,
    skirtGridColor: 0x8f887b,
    nightFactor: 0.0,
  },
  dusk: {
    zenith: new THREE.Color(0x102136),
    horizon: new THREE.Color(0x52657a),
    groundHaze: new THREE.Color(0x2c3642),
    sunTint: new THREE.Color(0xe89a63),
    clear: 0x3b4d60,
    fogDensity: 0.000058,
    hazeDensity: 0.000068,
    rayleighScale: 0.85,
    mieScale: 0.52,
    hemiSky: 0x84a5c7,
    hemiGround: 0x362f28,
    hemiIntensity: 0.54,
    sunColor: 0xffc085,
    sunIntensity: 1.38,
    sunDir: [3400, 1050, 2400],
    exposure: 1.02,
    envIntensity: 0.50,
    terrainDesat: 0.28,
    terrainBrightness: 0.68,
    terrainContrast: 1.12,
    terrainTint: 0xc8d0da,
    hillshadeStrength: 0.32,
    skirtColor: 0x2b3642,
    skirtGridColor: 0x415263,
    nightFactor: 0.65,
  },
  night: {
    zenith: new THREE.Color(0x040911),
    horizon: new THREE.Color(0x112030),
    groundHaze: new THREE.Color(0x0a131c),
    sunTint: new THREE.Color(0x5c8ab8),
    clear: 0x0b1520,
    fogDensity: 0.000082,
    hazeDensity: 0.000088,
    rayleighScale: 0.35,
    mieScale: 0.14,
    hemiSky: 0x39587a,
    hemiGround: 0x0e1319,
    hemiIntensity: 0.30,
    sunColor: 0x89b4e0,
    sunIntensity: 0.58,
    sunDir: [-2400, 1650, 1900],
    exposure: 0.96,
    envIntensity: 0.30,
    terrainDesat: 0.65,
    terrainBrightness: 0.32,
    terrainContrast: 1.20,
    terrainTint: 0x6f8fb0,
    hillshadeStrength: 0.24,
    skirtColor: 0x0b141e,
    skirtGridColor: 0x1c3042,
    nightFactor: 1.0,
  },
};

/**
 * Physically inspired Rayleigh + Mie atmospheric scattering sky dome.
 * Eliminates flat 3-color gradient banding and seamlessly blends the lower
 * hemisphere into the ground dust/haze so the horizon never cuts to void.
 */
function createSkyDome(radius, sunDir, opts = {}) {
  const uniforms = {
    uZenith: { value: SKY_PRESETS.day.zenith.clone() },
    uHorizon: { value: SKY_PRESETS.day.horizon.clone() },
    uGroundHaze: { value: SKY_PRESETS.day.groundHaze.clone() },
    uSunTint: { value: SKY_PRESETS.day.sunTint.clone() },
    uSunDir: { value: sunDir.clone().normalize() },
    uMieScale: { value: SKY_PRESETS.day.mieScale },
    uTime: { value: 0.0 },
    uWindDir: { value: new THREE.Vector2(0.012, -0.004) },
    uCloudOpacity: { value: opts.clouds === false ? 0.0 : 0.44 },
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
      uniform vec3 uGroundHaze;
      uniform vec3 uSunTint;
      uniform vec3 uSunDir;
      uniform float uMieScale;
      uniform float uTime;
      uniform vec2 uWindDir;
      uniform float uCloudOpacity;
      varying vec3 vWorldDir;

      float skyHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }
      float skyNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(mix(skyHash(i), skyHash(i + vec2(1.0, 0.0)), u.x),
                   mix(skyHash(i + vec2(0.0, 1.0)), skyHash(i + vec2(1.0, 1.0)), u.x), u.y);
      }
      float skyFbm(vec2 p) {
        float v = 0.0;
        float a = 0.52;
        for (int i = 0; i < 4; i++) {
          v += a * skyNoise(p);
          p = p * 2.08 + vec2(17.3, 9.1);
          a *= 0.48;
        }
        return v;
      }

      void main() {
        vec3 d = normalize(vWorldDir);
        vec3 s = normalize(uSunDir);
        float elev = d.y;

        // Rayleigh optical depth curve: steeper color transition near horizon
        float up = pow(clamp(elev, 0.0, 1.0), 0.52);
        vec3 skyCol = mix(uHorizon, uZenith, up);

        // Henyey-Greenstein-inspired forward Mie scattering around the sun
        float cosTheta = max(dot(d, s), 0.0);
        float mieBroad = pow(cosTheta, 6.0) * 0.26 * uMieScale;
        float mieHalo = pow(cosTheta, 64.0) * 0.55 * uMieScale;
        float sunDisc = smoothstep(0.9992, 0.99985, cosTheta) * 1.4;

        // Horizon turbidity dust band (arid desert aerial scatter)
        float horizonBand = exp(-abs(elev) * 11.0);
        skyCol += uSunTint * (mieBroad + mieHalo + sunDisc);
        skyCol = mix(skyCol, mix(uHorizon, uSunTint, 0.18), horizonBand * 0.42);

        // High-altitude wind-drifted cirrus & desert cumulus deck
        if (elev > 0.025 && uCloudOpacity > 0.01) {
          vec2 cUv = (d.xz / (elev + 0.16)) * 0.65 + uWindDir * uTime;
          float c1 = skyFbm(cUv);
          float c2 = skyFbm(cUv * 2.1 - uWindDir * uTime * 0.35 + vec2(4.2, 7.8));
          float cloudMask = smoothstep(0.50, 0.78, c1 * 0.68 + c2 * 0.32);
          float altFade = smoothstep(0.025, 0.22, elev) * (1.0 - smoothstep(0.86, 0.99, elev) * 0.35);
          vec3 cloudBase = mix(uHorizon * 1.08, vec3(0.97, 0.97, 0.98), 0.55);
          vec3 cloudLit = mix(cloudBase, uSunTint * 1.15, pow(cosTheta, 3.0) * 0.45 + uMieScale * 0.22);
          skyCol = mix(skyCol, cloudLit, cloudMask * altFade * uCloudOpacity);
        }

        // Smooth lower hemisphere blend so below-horizon matches terrain dust
        float below = smoothstep(0.02, -0.14, elev);
        vec3 col = mix(skyCol, uGroundHaze, below);

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 40, 24), mat);
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;
  return { mesh, uniforms };
}

/** Generate a sky-coupled offline PMREM IBL environment map for glass towers & PBR GLBs. */
function createSkyEnvMap(renderer, preset) {
  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    const sunDir = new THREE.Vector3(...(preset?.sunDir ?? SKY_PRESETS.day.sunDir)).normalize();
    const envSky = createSkyDome(24, sunDir, { clouds: false });
    envSky.uniforms.uZenith.value.copy(preset?.zenith ?? SKY_PRESETS.day.zenith);
    envSky.uniforms.uHorizon.value.copy(preset?.horizon ?? SKY_PRESETS.day.horizon);
    envSky.uniforms.uGroundHaze.value.copy(preset?.groundHaze ?? SKY_PRESETS.day.groundHaze);
    envSky.uniforms.uSunTint.value.copy(preset?.sunTint ?? SKY_PRESETS.day.sunTint);
    envSky.uniforms.uMieScale.value = (preset?.mieScale ?? 0.28) * 1.25;
    envScene.add(envSky.mesh);
    const rt = pmrem.fromScene(envScene, 0.035);
    envSky.mesh.geometry.dispose();
    envSky.mesh.material.dispose();
    pmrem.dispose();
    return rt;
  } catch {
    return null;
  }
}

/**
 * Create an outer horizon ground skirt with seamless aerial-perspective fade
 * so terrain tiles never drop abruptly into void.
 */
function createHorizonSkirt(radius) {
  const uniforms = {
    uColor: { value: new THREE.Color(SKY_PRESETS.day.skirtColor) },
    uHorizonColor: { value: new THREE.Color(SKY_PRESETS.day.horizon) },
    uGridColor: { value: new THREE.Color(SKY_PRESETS.day.skirtGridColor) },
    uCenter: { value: new THREE.Vector2(0, 0) },
    uInnerRadius: { value: 2500 },
    uOuterRadius: { value: radius },
  };
  const geom = new THREE.PlaneGeometry(radius * 2, radius * 2, 1, 1);
  geom.rotateX(-Math.PI / 2);
  const mat = new THREE.ShaderMaterial({
    uniforms,
    depthWrite: true,
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uGridColor;
      uniform vec2 uCenter;
      uniform float uInnerRadius;
      uniform float uOuterRadius;
      varying vec3 vWorldPos;
      void main() {
        float dist = length(vWorldPos.xz - uCenter);
        vec2 g = abs(fract(vWorldPos.xz / 1000.0 - 0.5) - 0.5) / fwidth(vWorldPos.xz / 1000.0);
        float line = 1.0 - min(min(g.x, g.y), 1.0);
        float gridFade = (1.0 - smoothstep(uInnerRadius * 0.9, uOuterRadius * 0.35, dist)) * 0.14;
        vec3 col = mix(uColor, uGridColor, line * gridFade);
        float horizonBlend = smoothstep(uInnerRadius * 1.15, uOuterRadius * 0.52, dist);
        col = mix(col, uHorizonColor, horizonBlend);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.renderOrder = -5;
  mesh.frustumCulled = false;
  return { mesh, uniforms };
}

/**
 * Initialize a shared Three.js renderer, scene, physical Rayleigh/Mie sky dome,
 * coupled lighting rig, procedural PMREM IBL, horizon skirt, OrbitControls,
 * and shadow frustum helper.
 */
export function createSimRendererScene(container, opts = {}) {
  const initialPresetName = opts.skyPreset ?? 'day';
  const preset0 = SKY_PRESETS[initialPresetName] ?? SKY_PRESETS.day;
  const clearColor = opts.clearColor ?? preset0.clear;
  const fogDensity = opts.fogDensity ?? preset0.fogDensity;
  const far = opts.far ?? 70000;
  const maxPixelRatio = opts.maxPixelRatio ?? 1.5;

  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxPixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setClearColor(clearColor);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = preset0.exposure;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(clearColor, fogDensity);

  let envRenderTarget = createSkyEnvMap(renderer, preset0);
  if (envRenderTarget?.texture) {
    scene.environment = envRenderTarget.texture;
    scene.environmentIntensity = preset0.envIntensity;
  }

  const camera = new THREE.PerspectiveCamera(46, window.innerWidth / window.innerHeight, 2, far);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.492;

  const hemiLight = new THREE.HemisphereLight(preset0.hemiSky, preset0.hemiGround, preset0.hemiIntensity);
  scene.add(hemiLight);

  const sun = new THREE.DirectionalLight(preset0.sunColor, preset0.sunIntensity);
  const activeSunDir = new THREE.Vector3(...(opts.sunPosition ?? preset0.sunDir));
  sun.position.copy(activeSunDir);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.00035;
  sun.shadow.normalBias = 0.04;
  scene.add(sun);
  scene.add(sun.target);

  const sky = createSkyDome(far * 0.72, sun.position);
  scene.add(sky.mesh);

  const horizonSkirt = createHorizonSkirt(far * 0.55);
  scene.add(horizonSkirt.mesh);

  let lastFitBox = null;
  let lastTileRadius = 2500;
  let currentPresetName = initialPresetName;

  function applySunPosition(box) {
    if (!box || box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const tileRadius = Math.max(800, Math.hypot(size.x, size.z) * 0.52);
    lastTileRadius = tileRadius;
    const shadowRadius = Math.min(tileRadius, 3200);
    const offset = activeSunDir.clone().normalize().multiplyScalar(tileRadius * 2.2);
    sun.position.copy(center).add(offset);
    sun.target.position.copy(center);
    sun.target.updateMatrixWorld();
    const cam = sun.shadow.camera;
    cam.left = -shadowRadius;
    cam.right = shadowRadius;
    cam.top = shadowRadius;
    cam.bottom = -shadowRadius;
    cam.near = Math.max(10, tileRadius * 0.08);
    cam.far = tileRadius * 5.2;
    cam.updateProjectionMatrix();

    const sunNorm = offset.clone().normalize();
    sky.mesh.position.copy(center);
    sky.uniforms.uSunDir.value.copy(sunNorm);
    activeTerrainGrade.uSunDir.value.copy(sunNorm);

    horizonSkirt.mesh.position.set(center.x, box.min.y - 0.6, center.z);
    horizonSkirt.uniforms.uCenter.value.set(center.x, center.z);
    horizonSkirt.uniforms.uInnerRadius.value = tileRadius * 0.85;

    activeTerrainGrade.uCenter.value.set(center.x, center.z);
    activeTerrainGrade.uHalfExtents.value.set(Math.max(400, size.x * 0.5), Math.max(400, size.z * 0.5));
    activeTerrainGrade.uFadeStart.value = tileRadius * 0.72;
    activeTerrainGrade.uFadeEnd.value = tileRadius * 0.98;
  }

  /** Dynamically tighten shadow frustum around camera focus with texel snapping for crisp close-up shadows. */
  function updateShadowFocus() {
    if (!lastFitBox) return;
    const camDist = camera.position.distanceTo(controls.target);
    const focusRadius = THREE.MathUtils.clamp(camDist * 0.85, 360, Math.min(lastTileRadius, 3200));
    const texelSize = (focusRadius * 2) / 2048;
    const snapX = Math.round(controls.target.x / texelSize) * texelSize;
    const snapY = Math.round(controls.target.y / texelSize) * texelSize;
    const snapZ = Math.round(controls.target.z / texelSize) * texelSize;
    const offset = activeSunDir.clone().normalize().multiplyScalar(Math.max(1400, focusRadius * 2.4));
    sun.target.position.set(snapX, snapY, snapZ);
    sun.position.set(snapX + offset.x, snapY + offset.y, snapZ + offset.z);
    sun.target.updateMatrixWorld();
    const cam = sun.shadow.camera;
    if (Math.abs(cam.right - focusRadius) > 8) {
      cam.left = -focusRadius;
      cam.right = focusRadius;
      cam.top = focusRadius;
      cam.bottom = -focusRadius;
      cam.near = Math.max(10, offset.length() - focusRadius * 2.2);
      cam.far = offset.length() + focusRadius * 2.8;
      cam.updateProjectionMatrix();
    }
  }

  function setSkyPreset(name = 'day') {
    const prevPreset = currentPresetName;
    currentPresetName = SKY_PRESETS[name] ? name : 'day';
    const p = SKY_PRESETS[currentPresetName];
    sky.uniforms.uZenith.value.copy(p.zenith);
    sky.uniforms.uHorizon.value.copy(p.horizon);
    sky.uniforms.uGroundHaze.value.copy(p.groundHaze);
    sky.uniforms.uSunTint.value.copy(p.sunTint);
    sky.uniforms.uMieScale.value = p.mieScale;

    renderer.setClearColor(p.clear);
    renderer.toneMappingExposure = p.exposure;
    if (scene.fog) {
      scene.fog.color.setHex(p.clear);
      scene.fog.density = p.fogDensity;
    }
    if (prevPreset !== currentPresetName) {
      const nextRt = createSkyEnvMap(renderer, p);
      if (nextRt?.texture) {
        if (envRenderTarget) envRenderTarget.dispose();
        envRenderTarget = nextRt;
        scene.environment = envRenderTarget.texture;
      }
    }
    if (scene.environment) scene.environmentIntensity = p.envIntensity;

    hemiLight.color.setHex(p.hemiSky);
    hemiLight.groundColor.setHex(p.hemiGround);
    hemiLight.intensity = p.hemiIntensity;

    sun.color.setHex(p.sunColor);
    sun.intensity = p.sunIntensity;
    activeSunDir.set(...p.sunDir);
    if (lastFitBox) {
      applySunPosition(lastFitBox);
    } else {
      const sunNorm = activeSunDir.clone().normalize();
      sky.uniforms.uSunDir.value.copy(sunNorm);
      activeTerrainGrade.uSunDir.value.copy(sunNorm);
    }

    horizonSkirt.uniforms.uColor.value.setHex(p.skirtColor);
    horizonSkirt.uniforms.uHorizonColor.value.copy(p.horizon);
    horizonSkirt.uniforms.uGridColor.value.setHex(p.skirtGridColor);

    activeTerrainGrade.uDesat.value = p.terrainDesat;
    activeTerrainGrade.uBrightness.value = p.terrainBrightness;
    activeTerrainGrade.uContrast.value = p.terrainContrast;
    activeTerrainGrade.uTint.value.setHex(p.terrainTint);
    activeTerrainGrade.uSkirtColor.value.setHex(p.skirtColor);
    activeTerrainGrade.uHorizonColor.value.copy(p.horizon);
    activeTerrainGrade.uHillshadeStrength.value = p.hillshadeStrength;
    activeTerrainGrade.uHazeDensity.value = p.hazeDensity;
    sky.uniforms.uCloudOpacity.value = currentPresetName === 'night' ? 0.16 : (currentPresetName === 'dusk' ? 0.38 : 0.44);
    return p;
  }

  function getSkyPreset() {
    return { name: currentPresetName, ...SKY_PRESETS[currentPresetName] };
  }

  function fitSunShadow(box) {
    if (!box || box.isEmpty()) return;
    lastFitBox = box.clone();
    applySunPosition(lastFitBox);
  }

  function setWindDirection(windVec) {
    if (!windVec) return;
    const len = Math.hypot(windVec.x || 0, windVec.z || 0);
    if (len > 0.1) {
      sky.uniforms.uWindDir.value.set((windVec.x / len) * 0.015, (windVec.z / len) * 0.015);
    }
  }

  function setQualityPreset(tier = 'high', composerHandle = null) {
    const t = tier === 'perf' ? 'perf' : (tier === 'ultra' ? 'ultra' : 'high');
    const dpr = window.devicePixelRatio || 1;
    const pr = t === 'perf' ? 1.0 : (t === 'ultra' ? Math.min(dpr, 2.0) : Math.min(dpr, 1.5));
    renderer.setPixelRatio(pr);
    const sz = renderer.getSize(new THREE.Vector2());
    renderer.setSize(sz.x, sz.y, false);
    const mapRes = t === 'perf' ? 1024 : (t === 'ultra' ? 4096 : 2048);
    if (sun.shadow.mapSize.x !== mapRes) {
      sun.shadow.mapSize.set(mapRes, mapRes);
      if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    }
    composerHandle?.setQuality?.(t);
    composerHandle?.setSize?.(sz.x, sz.y);
    return t;
  }

  setSkyPreset(initialPresetName);
  scene.userData.updateShadowFocus = updateShadowFocus;
  scene.userData.updateSky = () => { sky.uniforms.uTime.value = performance.now() * 0.001; };

  return {
    renderer,
    scene,
    camera,
    controls,
    sun,
    hemiLight,
    skyDome: sky.mesh,
    horizonSkirt: horizonSkirt.mesh,
    setSkyPreset,
    getSkyPreset,
    fitSunShadow,
    updateShadowFocus,
    setWindDirection,
    setQualityPreset,
  };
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
        o.material = new THREE.MeshStandardMaterial({ color: 0x9b8f7b, roughness: 0.94, metalness: 0.02 });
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
      new THREE.MeshStandardMaterial({ color: 0x9b8f7b, roughness: 0.94, metalness: 0.02, side: THREE.DoubleSide })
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
 * with topographic hillshade micro-contrast and distance-coupled aerial perspective.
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
    if (!geom.getAttribute('normal')) {
      geom.computeVertexNormals();
    }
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

  const mat = new THREE.MeshStandardMaterial({
    map: texture,
    roughness: 0.94,
    metalness: 0.02,
    alphaTest: 0.4,
    transparent: true,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uDesat = activeTerrainGrade.uDesat;
    shader.uniforms.uBrightness = activeTerrainGrade.uBrightness;
    shader.uniforms.uContrast = activeTerrainGrade.uContrast;
    shader.uniforms.uTint = activeTerrainGrade.uTint;
    shader.uniforms.uSkirtColor = activeTerrainGrade.uSkirtColor;
    shader.uniforms.uHorizonColor = activeTerrainGrade.uHorizonColor;
    shader.uniforms.uCenter = activeTerrainGrade.uCenter;
    shader.uniforms.uHalfExtents = activeTerrainGrade.uHalfExtents;
    shader.uniforms.uFadeStart = activeTerrainGrade.uFadeStart;
    shader.uniforms.uFadeEnd = activeTerrainGrade.uFadeEnd;
    shader.uniforms.uSunDir = activeTerrainGrade.uSunDir;
    shader.uniforms.uHillshadeStrength = activeTerrainGrade.uHillshadeStrength;
    shader.uniforms.uHazeDensity = activeTerrainGrade.uHazeDensity;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vDrapeWorldPos;
        varying vec3 vDrapeWorldNormal;`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vDrapeWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vDrapeWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uDesat;
        uniform float uBrightness;
        uniform float uContrast;
        uniform vec3 uTint;
        uniform vec3 uSkirtColor;
        uniform vec3 uHorizonColor;
        uniform vec2 uCenter;
        uniform vec2 uHalfExtents;
        uniform float uFadeStart;
        uniform float uFadeEnd;
        uniform vec3 uSunDir;
        uniform float uHillshadeStrength;
        uniform float uHazeDensity;
        varying vec3 vDrapeWorldPos;
        varying vec3 vDrapeWorldNormal;
        float terrHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }
        float terrNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float a = terrHash(i);
          float b = terrHash(i + vec2(1.0, 0.0));
          float c = terrHash(i + vec2(0.0, 1.0));
          float d = terrHash(i + vec2(1.0, 1.0));
          return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
        }
        float terrFbm(vec2 p) {
          return terrNoise(p) * 0.56 + terrNoise(p * 2.13 + 11.7) * 0.29 + terrNoise(p * 4.41 + 27.3) * 0.15;
        }`
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        float terrMicroRough = 0.92;
        {
          float luma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          vec3 graded = mix(diffuseColor.rgb, vec3(luma), uDesat);
          graded = (graded - 0.5) * uContrast + 0.5;
          // Topographic DEM hillshade micro-relief
          vec3 nW = normalize(vDrapeWorldNormal);
          float ndl = clamp(dot(nW, normalize(uSunDir)), 0.0, 1.0);
          float hill = mix(1.0 - uHillshadeStrength, 1.0 + uHillshadeStrength * 0.45, ndl);
          // Smooth multi-scale desert sand ripple & urban aggregate micro-detail up close
          float camD = length(cameraPosition - vDrapeWorldPos);
          float closeMask = 1.0 - smoothstep(110.0, 860.0, camD);
          float macroN = terrFbm(vDrapeWorldPos.xz * 0.055);
          float fineN = terrNoise(vDrapeWorldPos.xz * 0.42);
          float detail = mix(0.97 + macroN * 0.06, 0.89 + macroN * 0.12 + fineN * 0.10, closeMask);
          terrMicroRough = mix(0.95, 0.83 + macroN * 0.13, closeMask);
          graded *= hill * detail;
          graded = max(graded, vec3(0.0)) * uBrightness * uTint;
          diffuseColor.rgb = graded;
        }`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = clamp(terrMicroRough, 0.78, 0.98);`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        {
          float camDNorm = length(cameraPosition - vDrapeWorldPos);
          float normMask = 1.0 - smoothstep(90.0, 720.0, camDNorm);
          if (normMask > 0.01) {
            vec2 pN = vDrapeWorldPos.xz * 0.24;
            float h0 = terrFbm(pN);
            float hx = terrFbm(pN + vec2(0.18, 0.0)) - h0;
            float hz = terrFbm(pN + vec2(0.0, 0.18)) - h0;
            vec3 perturb = normalize(vec3(-hx * 1.45, 1.0, -hz * 1.45));
            normal = normalize(mix(normal, normalize(normal + vec3(perturb.x, perturb.z, 0.0) * 0.42), normMask * 0.65));
          }
        }`
      )
      .replace(
        '#include <dithering_fragment>',
        `#include <dithering_fragment>
        {
          // Seamless rectangular tile-edge blend into desert skirt + aerial horizon haze
          vec2 dBox = abs(vDrapeWorldPos.xz - uCenter) / max(uHalfExtents, vec2(200.0));
          float boxEdge = smoothstep(0.76, 0.985, max(dBox.x, dBox.y));
          float radialDist = length(vDrapeWorldPos.xz - uCenter);
          float radialEdge = smoothstep(uFadeStart, uFadeEnd, radialDist);
          float edgeBlend = max(boxEdge, radialEdge);
          gl_FragColor.rgb = mix(gl_FragColor.rgb, uSkirtColor, edgeBlend * 0.88);

          float camDist = length(cameraPosition - vDrapeWorldPos);
          float aerial = 1.0 - exp(-camDist * uHazeDensity);
          float horizonMix = clamp(max(edgeBlend * 0.62, aerial * 0.64), 0.0, 0.95);
          gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizonColor, horizonMix);
        }`
      );
  };
  mat.customProgramCacheKey = () => 'emad-tactical-drape-v4-microdetail';

  terrainObject.traverse((o) => {
    if (!o.isMesh) return;
    const mesh = new THREE.Mesh(o.geometry, mat);
    mesh.userData.sharedGeometry = true;
    mesh.receiveShadow = true;
    mesh.renderOrder = 1;
    targetGroup.add(mesh);
  });
  return true;
}

/**
 * Create a production post-processing pipeline using local vendored Three.js
 * addons: Ground Truth Ambient Occlusion (GTAOPass) for crisp urban contact
 * shadows + optional restrained UnrealBloomPass + OutputPass.
 * Falls back gracefully to direct `renderer.render(scene, camera)` if needed.
 */
export function createTacticalComposer(renderer, scene, camera, opts = {}) {
  let bloomEnabled = opts.enabled ?? false;
  let aoEnabled = opts.aoEnabled !== false;
  let composer = null;
  let gtaoPass = null;
  let bloomPass = null;
  let ready = false;

  const strength = opts.strength ?? 0.16;
  const radius = opts.radius ?? 0.32;
  const threshold = opts.threshold ?? 0.94;

  Promise.all([
    import('three/addons/postprocessing/EffectComposer.js'),
    import('three/addons/postprocessing/RenderPass.js'),
    import('three/addons/postprocessing/GTAOPass.js'),
    import('three/addons/postprocessing/UnrealBloomPass.js'),
    import('three/addons/postprocessing/OutputPass.js'),
  ])
    .then(([{ EffectComposer }, { RenderPass }, { GTAOPass }, { UnrealBloomPass }, { OutputPass }]) => {
      const size = renderer.getSize(new THREE.Vector2());
      composer = new EffectComposer(renderer);
      composer.setPixelRatio(renderer.getPixelRatio());
      composer.setSize(size.x, size.y);
      composer.addPass(new RenderPass(scene, camera));

      try {
        gtaoPass = new GTAOPass(scene, camera, size.x, size.y);
        gtaoPass.output = GTAOPass.OUTPUT.Default;
        gtaoPass.updateGtaoMaterial({
          radius: opts.aoRadius ?? 12.0,
          distanceExponent: 1.6,
          thickness: 4.5,
          scale: 1.05,
          samples: 12,
          distanceFallOff: 1.0,
        });
        gtaoPass.updatePdMaterial({
          lumaPhi: 10,
          depthPhi: 2,
          normalPhi: 3,
          radius: 6,
          rings: 2,
          samples: 12,
        });
        gtaoPass.enabled = aoEnabled;
        const origGtaoRender = gtaoPass.render.bind(gtaoPass);
        gtaoPass.render = (rend, writeBuffer, readBuffer, deltaTime, maskActive) => {
          const hiddenForGtao = [];
          scene.traverse((obj) => {
            if (!obj.visible) return;
            if (obj.isSprite || obj.isLine || obj.userData?.skipGtao) {
              obj.visible = false;
              hiddenForGtao.push(obj);
            }
          });
          try {
            origGtaoRender(rend, writeBuffer, readBuffer, deltaTime, maskActive);
          } finally {
            for (let i = 0; i < hiddenForGtao.length; i++) {
              hiddenForGtao[i].visible = true;
            }
          }
        };
        composer.addPass(gtaoPass);
      } catch (aoErr) {
        console.warn('[scene-core] GTAOPass unavailable; continuing without screen-space AO:', aoErr);
        gtaoPass = null;
      }

      bloomPass = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), strength, radius, threshold);
      bloomPass.enabled = bloomEnabled;
      composer.addPass(bloomPass);
      composer.addPass(new OutputPass());
      ready = true;
    })
    .catch((err) => {
      console.warn('[scene-core] Post-processing unavailable; using direct WebGL render:', err);
      ready = false;
    });

  return {
    render() {
      if (typeof scene.userData?.updateShadowFocus === 'function') {
        scene.userData.updateShadowFocus();
      }
      if (typeof scene.userData?.updateSky === 'function') {
        scene.userData.updateSky();
      }
      const useComposer = ready && composer && (aoEnabled || bloomEnabled);
      if (useComposer) {
        composer.render();
      } else {
        renderer.render(scene, camera);
      }
    },
    setSize(width, height) {
      if (composer) {
        composer.setPixelRatio(renderer.getPixelRatio());
        composer.setSize(width, height);
      }
      if (gtaoPass) {
        gtaoPass.setSize(width, height);
      }
      if (bloomPass) {
        bloomPass.setSize(width, height);
      }
    },
    setQuality(tier = 'high') {
      if (!gtaoPass) return;
      const samples = tier === 'perf' ? 6 : (tier === 'ultra' ? 20 : 12);
      gtaoPass.updateGtaoMaterial({ samples });
    },
    setEnabled(flag) {
      bloomEnabled = Boolean(flag);
      if (bloomPass) bloomPass.enabled = bloomEnabled;
    },
    isEnabled() {
      return bloomEnabled;
    },
    setAoEnabled(flag) {
      aoEnabled = Boolean(flag);
      if (gtaoPass) gtaoPass.enabled = aoEnabled;
    },
    isAoEnabled() {
      return aoEnabled;
    },
  };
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
        vec3 deep = vec3(0.05, 0.17, 0.26);
        vec3 crest = vec3(0.16, 0.38, 0.52);
        vec3 col = mix(deep, crest, shimmer * 0.40);
        gl_FragColor = vec4(col, 0.66);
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
      const flySpeed = Math.max(minSpeed, camera.position.distanceTo(controls.target) * distFactor);
      camera.getWorldDirection(fwd);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-6) fwd.normalize();
      right.crossVectors(fwd, upAxis).normalize();
      delta.set(0, 0, 0);
      if (keysHeld.has('w')) delta.add(fwd);
      if (keysHeld.has('s')) delta.sub(fwd);
      if (keysHeld.has('d')) delta.add(right);
      if (keysHeld.has('a')) delta.sub(right);
      if (keysHeld.has('e')) delta.y += verticalScale;
      if (keysHeld.has('q')) delta.y -= verticalScale;
      if (delta.lengthSq() <= 0) return false;
      delta.normalize().multiplyScalar(flySpeed * dtWall);
      camera.position.add(delta);
      controls.target.add(delta);
      return true;
    },
  };
}
