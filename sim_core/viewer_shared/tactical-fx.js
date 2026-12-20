/**
 * Restrained Lattice-style tactical COP primitives, conformed 3D asphalt road
 * ribbons, altitude drop-lines, and normal-blended volumetric smoke/dust plumes
 * for EMAD 3D viewers (sim/, salvo_defense/, sensor_coverage/).
 *
 * Design rules:
 * - Terrain & architecture are the visual hero; overlays stay crisp, thin, and muted.
 * - NormalBlending (not AdditiveBlending) for volumes, rings, ribbons, and smoke
 *   so daylight & dusk scenes never look like neon arcade graphics.
 */
import * as THREE from 'three';

/**
 * Ultra-restrained translucent curtain material for civil airspace corridors,
 * protected zones, and sensor domes. Normal-blended so it never blows out the sky.
 */
export function createTacticalVolumeMaterial(colorHex, opts = {}) {
  const col = new THREE.Color(colorHex);
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: col },
      uBaseAlpha: { value: opts.baseAlpha ?? 0.015 },
      uRimAlpha: { value: opts.rimAlpha ?? 0.095 },
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
    vertexShader: /* glsl */ `
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      varying vec2 vUv;
      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vViewDir = normalize(cameraPosition - wp.xyz);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uBaseAlpha;
      uniform float uRimAlpha;
      varying vec3 vNormalW;
      varying vec3 vViewDir;
      varying vec2 vUv;
      void main() {
        float ndv = abs(dot(normalize(vNormalW), normalize(vViewDir)));
        float fresnel = pow(1.0 - ndv, 3.0);
        float edgeCap = smoothstep(0.0, 0.03, vUv.y) * smoothstep(1.0, 0.97, vUv.y);
        float edgeLine = (1.0 - edgeCap) * 0.14;
        float alpha = uBaseAlpha + fresnel * uRimAlpha + edgeLine;
        gl_FragColor = vec4(uColor, clamp(alpha, 0.0, 0.18));
      }
    `,
  });
}

/**
 * Restrained Lattice-style tactical perimeter cylinder: razor-thin top & bottom
 * vector boundary rings, 8 subtle compass altitude ticks, and a whisper-thin shell.
 */
export function createTacticalCylinderVolume(radius, height, colorHex, opts = {}) {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  const segments = opts.segments ?? 64;

  const shell = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius, height, segments, 1, true),
    createTacticalVolumeMaterial(colorHex, {
      baseAlpha: opts.baseAlpha ?? 0.012,
      rimAlpha: opts.rimAlpha ?? 0.085,
    }),
  );
  shell.renderOrder = 4;
  group.add(shell);

  // Crisp 1-line vector perimeter rings at top and bottom
  const topPts = [];
  const botPts = [];
  for (let i = 0; i <= segments; i++) {
    const th = (i / segments) * Math.PI * 2;
    const x = Math.cos(th) * radius;
    const z = Math.sin(th) * radius;
    topPts.push(new THREE.Vector3(x, height * 0.5, z));
    botPts.push(new THREE.Vector3(x, -height * 0.5, z));
  }
  const ringMat = new THREE.LineBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: opts.ringOpacity ?? 0.58,
    depthWrite: false,
  });
  group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(topPts), ringMat));
  group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(botPts), ringMat.clone()));

  // 8 thin vertical compass tick struts to convey altitude without visual bulk
  const tickPts = [];
  for (let i = 0; i < 8; i++) {
    const th = (i / 8) * Math.PI * 2;
    const x = Math.cos(th) * radius;
    const z = Math.sin(th) * radius;
    tickPts.push(x, -height * 0.5, z, x, height * 0.5, z);
  }
  const tickGeom = new THREE.BufferGeometry();
  tickGeom.setAttribute('position', new THREE.Float32BufferAttribute(tickPts, 3));
  const tickMat = new THREE.LineBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: (opts.ringOpacity ?? 0.58) * 0.42,
    depthWrite: false,
  });
  group.add(new THREE.LineSegments(tickGeom, tickMat));

  return group;
}

const _impactRingGeomCache = new Map();
const _impactRingMatCache = new Map();

function getImpactRingGeometry(radius) {
  const key = Math.round(radius * 2) / 2;
  if (_impactRingGeomCache.has(key)) return _impactRingGeomCache.get(key);
  const g = new THREE.PlaneGeometry(key * 2.0, key * 2.0);
  g.rotateX(-Math.PI / 2);
  _impactRingGeomCache.set(key, g);
  return g;
}

function getImpactRingMaterial(colorHex, hazardous) {
  const key = `${colorHex}_${hazardous ? 1 : 0}`;
  if (_impactRingMatCache.has(key)) return _impactRingMatCache.get(key);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uHazardous: { value: hazardous ? 1.0 : 0.0 },
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
    polygonOffset: true,
    polygonOffsetFactor: -8,
    polygonOffsetUnits: -8,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uHazardous;
      varying vec2 vUv;
      void main() {
        vec2 p = (vUv - 0.5) * 2.0;
        float d = length(p);
        if (d > 1.0) discard;

        // Crisp Lattice-style dark-haloed tactical ring + center pip
        float ring = smoothstep(0.72, 0.80, d) * (1.0 - smoothstep(0.88, 0.96, d));
        float halo = smoothstep(0.64, 0.74, d) * (1.0 - smoothstep(0.92, 1.0, d));
        float pip = 1.0 - smoothstep(0.14, 0.24, d);
        float fill = (1.0 - smoothstep(0.0, 0.78, d)) * (0.14 + 0.10 * uHazardous);

        // Subtle crosshair ticks for hazardous hits
        float crossX = (1.0 - smoothstep(0.04, 0.09, abs(p.y))) * step(0.36, abs(p.x)) * step(abs(p.x), 0.72);
        float crossY = (1.0 - smoothstep(0.04, 0.09, abs(p.x))) * step(0.36, abs(p.y)) * step(abs(p.y), 0.72);
        float ticks = max(crossX, crossY) * uHazardous * 0.75;

        float ink = max(max(ring, pip), ticks);
        vec3 darkHalo = vec3(0.04, 0.06, 0.08);
        vec3 col = mix(darkHalo, uColor, clamp(ink * 1.15 + fill * 0.8, 0.0, 1.0));
        float alpha = clamp(max(max(ink * 0.92, halo * 0.45), fill), 0.0, 0.92);
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
  _impactRingMatCache.set(key, mat);
  return mat;
}

/**
 * Ground-projected tactical crosshair impact ring + thin vertical severity pin.
 * Sized cleanly so buildings and road geometry remain readable underneath.
 */
export function createImpactMarker(colorHex, radius, hazardous, inspectData) {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  const compactR = Math.max(5, radius * 0.62);
  const ringGeom = getImpactRingGeometry(compactR);
  const ringMat = getImpactRingMaterial(colorHex, hazardous);
  const disc = new THREE.Mesh(ringGeom, ringMat);
  disc.renderOrder = 12;
  disc.userData.sharedGeometry = true;
  if (inspectData) disc.userData.inspect = inspectData;
  group.add(disc);

  if (hazardous) {
    const pinH = Math.max(10, compactR * 1.15);
    const pinGeom = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, pinH, 0),
    ]);
    const pinMat = new THREE.LineBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.65,
    });
    group.add(new THREE.Line(pinGeom, pinMat));
  }
  return { group, pickTarget: disc };
}

/**
 * Minimal crisp radar observation diamond ping (normal-blended).
 */
export function createRadarObsReticle(colorHex = 0x38bdf8) {
  const group = new THREE.Group();
  const diamond = new THREE.Mesh(
    new THREE.OctahedronGeometry(3.6, 0),
    new THREE.MeshBasicMaterial({
      color: colorHex,
      wireframe: true,
      transparent: true,
      opacity: 0.68,
    }),
  );
  const core = new THREE.Mesh(
    new THREE.OctahedronGeometry(1.4, 0),
    new THREE.MeshBasicMaterial({
      color: 0xe2f4ff,
      transparent: true,
      opacity: 0.85,
    }),
  );
  group.add(diamond, core);
  return group;
}

/**
 * Restrained translucent tactical gate for safe-window optimizer candidates.
 */
export function createSafeWindowGate(colorHex, selected, inspectData) {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  const rOuter = selected ? 18 : 9.5;
  const rInner = selected ? 15.2 : 7.8;
  const ringMat = new THREE.MeshBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: selected ? 0.88 : 0.34,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const ring = new THREE.Mesh(new THREE.RingGeometry(rInner, rOuter, 24), ringMat);
  ring.rotation.x = -Math.PI / 2;
  if (inspectData) ring.userData.inspect = inspectData;
  group.add(ring);

  if (selected) {
    const vRing = new THREE.Mesh(new THREE.RingGeometry(rInner * 0.9, rOuter * 0.94, 24), ringMat.clone());
    if (inspectData) vRing.userData.inspect = inspectData;
    group.add(vRing);
    const core = new THREE.Mesh(
      new THREE.OctahedronGeometry(4.2, 0),
      new THREE.MeshBasicMaterial({ color: 0x69f0ae }),
    );
    group.add(core);
  }

  const hitMesh = new THREE.Mesh(
    new THREE.SphereGeometry(rOuter * 0.95, 8, 6),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.0, depthWrite: false }),
  );
  if (inspectData) hitMesh.userData.inspect = inspectData;
  group.add(hitMesh);

  return { group, pickTarget: hitMesh };
}

/**
 * Crisp, normal-blended trajectory ribbon (threat, interceptor, trails).
 */
export function createTacticalRibbon(points, colorHex, opts = {}) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const radius = opts.radius ?? 1.25;
  const curve = new THREE.CatmullRomCurve3(points);
  const segs = Math.min(220, Math.max(16, points.length * 2));
  const geom = new THREE.TubeGeometry(curve, segs, radius, 6, false);
  const mat = new THREE.MeshBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: opts.opacity ?? 0.65,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.userData.skipGtao = true;
  return mesh;
}

/**
 * Subtle vertical altitude drop-lines from a 3D trajectory down to ground Y
 * so 3D altitude and ground track alignment read immediately like Lattice/Gaia.
 */
export function createAltitudeDropLines(points, groundY, colorHex, opts = {}) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const step = Math.max(1, opts.step ?? Math.ceil(points.length / 22));
  const verts = [];
  for (let i = 0; i < points.length; i += step) {
    const p = points[i];
    verts.push(p.x, groundY, p.z, p.x, p.y, p.z);
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  const mat = new THREE.LineBasicMaterial({
    color: colorHex,
    transparent: true,
    opacity: opts.opacity ?? 0.22,
    depthWrite: false,
  });
  return new THREE.LineSegments(geom, mat);
}

/**
 * Brief intercept flash + expanding shockwave ring (normal-blended outer ring
 * with compact bright core so it pairs naturally with volumetric smoke).
 */
export function createInterceptBurst(colorCore = 0xfff3d1, colorRing = 0xe8b058) {
  const core = new THREE.Mesh(
    new THREE.SphereGeometry(12, 12, 10),
    new THREE.MeshBasicMaterial({
      color: colorCore,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  const shockRing = new THREE.Mesh(
    new THREE.RingGeometry(28, 34, 48),
    new THREE.MeshBasicMaterial({
      color: colorRing,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.0,
      depthWrite: false,
    }),
  );
  shockRing.rotation.x = -Math.PI / 2;
  return { core, shockRing };
}

function classifyRoadSpec(road, defaultWidthM) {
  const raw = String(road?.highway || road?.roadClass || road?.class || road?.type || '').toLowerCase();
  if (raw.includes('motorway') || raw.includes('trunk') || raw.includes('highway')) {
    return { roadClass: 2, halfW: (road?.widthM ?? 14.4) * 0.5, yOff: 0.14 };
  }
  if (raw.includes('primary') || raw.includes('secondary') || raw.includes('arterial')) {
    return { roadClass: 1, halfW: (road?.widthM ?? 9.4) * 0.5, yOff: 0.07 };
  }
  return { roadClass: 0, halfW: (road?.widthM ?? defaultWidthM) * 0.5, yOff: 0.0 };
}

/**
 * Build conformed 3D asphalt road ribbons with OSM road-class hierarchy:
 * - Highways/trunks (14.4 m): dual carriageway with central concrete/sand median & dual dashes
 * - Primary/secondary arterials (9.4 m): wide weathered tarmac with crisp centerline
 * - Local streets (5.6 m): subtle desert-dusted tarmac
 */
export function createConformedRoadMesh(roads, opts = {}) {
  const defaultWidthM = opts.widthM ?? 5.6;
  const yLift = opts.yLift ?? 0.55;
  const positions = [];
  const uvs = [];
  const roadClasses = [];
  const indices = [];

  for (const road of roads || []) {
    const pts = road.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    const { roadClass, halfW, yOff } = classifyRoadSpec(road, defaultWidthM);
    let distAcc = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const ax = a[0], ay = a[2] + yLift + yOff, az = -a[1];
      const bx = b[0], by = b[2] + yLift + yOff, bz = -b[1];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 0.25) continue;
      const rx = (-dz / len) * halfW;
      const rz = (dx / len) * halfW;
      const baseV = positions.length / 3;
      positions.push(
        ax - rx, ay, az - rz,
        ax + rx, ay, az + rz,
        bx + rx, by, bz + rz,
        bx - rx, by, bz - rz,
      );
      uvs.push(
        0, distAcc,
        1, distAcc,
        1, distAcc + len,
        0, distAcc + len,
      );
      roadClasses.push(roadClass, roadClass, roadClass, roadClass);
      indices.push(baseV, baseV + 1, baseV + 2, baseV, baseV + 2, baseV + 3);
      distAcc += len;
    }
  }

  if (positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute('aRoadClass', new THREE.Float32BufferAttribute(roadClasses, 1));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uAsphalt: { value: new THREE.Color(opts.asphaltColor ?? 0x585b5e) },
      uShoulder: { value: new THREE.Color(opts.shoulderColor ?? 0x878073) },
      uMedian: { value: new THREE.Color(opts.medianColor ?? 0x9b9282) },
      uMarking: { value: new THREE.Color(opts.markingColor ?? 0xc8c3b8) },
    },
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    vertexShader: /* glsl */ `
      attribute float aRoadClass;
      varying vec2 vRoadUv;
      varying float vRoadClass;
      void main() {
        vRoadUv = uv;
        vRoadClass = aRoadClass;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uAsphalt;
      uniform vec3 uShoulder;
      uniform vec3 uMedian;
      uniform vec3 uMarking;
      varying vec2 vRoadUv;
      varying float vRoadClass;
      void main() {
        float u = vRoadUv.x;
        float v = vRoadUv.y;
        float edgeMask = smoothstep(0.0, 0.13, u) * smoothstep(1.0, 0.87, u);
        vec3 asphaltCol = mix(uAsphalt * 1.06, uAsphalt * 0.88, step(1.5, vRoadClass));
        vec3 col = mix(uShoulder, asphaltCol, edgeMask);

        if (vRoadClass > 1.5) {
          float median = 1.0 - smoothstep(0.055, 0.085, abs(u - 0.5));
          col = mix(col, uMedian, median);
          float laneL = 1.0 - smoothstep(0.015, 0.032, abs(u - 0.27));
          float laneR = 1.0 - smoothstep(0.015, 0.032, abs(u - 0.73));
          float dash = step(0.42, fract(v / 16.0));
          col = mix(col, uMarking, max(laneL, laneR) * dash * 0.50);
        } else {
          float centerBand = 1.0 - smoothstep(0.025, 0.06, abs(u - 0.5));
          float dash = step(0.46, fract(v / 14.0));
          float markStrength = vRoadClass > 0.5 ? 0.48 : 0.34;
          col = mix(col, uMarking, centerBand * dash * markStrength);
        }
        float alpha = smoothstep(0.0, 0.09, u) * smoothstep(1.0, 0.91, u) * (vRoadClass > 0.5 ? 0.80 : 0.72);
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });

  const mesh = new THREE.Mesh(geom, mat);
  mesh.userData.skipGtao = true;
  mesh.renderOrder = 2;
  return mesh;
}

/**
 * Lightweight instanced Riyadh street-scale urban props (date palms & streetlights)
 * placed along OSM road corridors. Costs only 4 GPU draw calls total and gives
 * immediate real-world street scale with dusk/night emissive streetlamps.
 */
export function createUrbanPropsLayer(roads, opts = {}) {
  const maxPalms = opts.maxPalms ?? 900;
  const maxPoles = opts.maxPoles ?? 700;
  const palmSpacing = opts.palmSpacingM ?? 46;
  const poleSpacing = opts.poleSpacingM ?? 62;
  const palmMatrices = [];
  const crownMatrices = [];
  const poleMatrices = [];
  const lampMatrices = [];

  const dummy = new THREE.Object3D();
  let roadIdx = 0;

  for (const road of roads || []) {
    const pts = road.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    roadIdx++;
    const { roadClass, halfW } = classifyRoadSpec(road, 5.6);
    const offsetDist = halfW + 2.4;
    let distPalm = (roadIdx * 17) % palmSpacing;
    let distPole = (roadIdx * 23) % poleSpacing;

    for (let i = 0; i < pts.length - 1; i++) {
      if (palmMatrices.length >= maxPalms && poleMatrices.length >= maxPoles) break;
      const a = pts[i];
      const b = pts[i + 1];
      const ax = a[0], ay = a[2], az = -a[1];
      const bx = b[0], by = b[2], bz = -b[1];
      const dx = bx - ax, dy = by - ay, dz = bz - az;
      const len = Math.hypot(dx, dz);
      if (len < 1.0) continue;
      const nx = -dz / len;
      const nz = dx / len;
      const heading = Math.atan2(dx, dz);

      let d = palmSpacing - distPalm;
      while (d <= len && palmMatrices.length < maxPalms) {
        const t = d / len;
        const side = (palmMatrices.length % 2 === 0) ? 1 : -1;
        const px = ax + dx * t + nx * offsetDist * side;
        const py = ay + dy * t;
        const pz = az + dz * t + nz * offsetDist * side;
        const hScale = 0.78 + ((palmMatrices.length * 37) % 100) * 0.0048;

        dummy.position.set(px, py + 3.4 * hScale, pz);
        dummy.rotation.set(0, (palmMatrices.length * 1.13) % (Math.PI * 2), 0);
        dummy.scale.set(1, hScale, 1);
        dummy.updateMatrix();
        palmMatrices.push(dummy.matrix.clone());

        dummy.position.set(px, py + 6.9 * hScale, pz);
        dummy.scale.set(hScale, hScale, hScale);
        dummy.updateMatrix();
        crownMatrices.push(dummy.matrix.clone());

        d += palmSpacing;
      }
      distPalm = (distPalm + len) % palmSpacing;

      if (roadClass >= 1 || roadIdx % 2 === 0) {
        let dp = poleSpacing - distPole;
        while (dp <= len && poleMatrices.length < maxPoles) {
          const t = dp / len;
          const side = (poleMatrices.length % 2 === 0) ? -1 : 1;
          const px = ax + dx * t + nx * (halfW + 1.2) * side;
          const py = ay + dy * t;
          const pz = az + dz * t + nz * (halfW + 1.2) * side;

          dummy.position.set(px, py + 4.4, pz);
          dummy.rotation.set(0, heading, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          poleMatrices.push(dummy.matrix.clone());

          dummy.position.set(px - nx * 0.85 * side, py + 8.7, pz - nz * 0.85 * side);
          dummy.updateMatrix();
          lampMatrices.push(dummy.matrix.clone());

          dp += poleSpacing;
        }
        distPole = (distPole + len) % poleSpacing;
      }
    }
  }

  const group = new THREE.Group();
  let lampMat = null;

  if (palmMatrices.length > 0) {
    const trunkGeom = new THREE.CylinderGeometry(0.18, 0.34, 6.8, 5);
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6f5c47, roughness: 0.94, metalness: 0.02 });
    const trunks = new THREE.InstancedMesh(trunkGeom, trunkMat, palmMatrices.length);
    trunks.castShadow = true;
    trunks.receiveShadow = true;
    for (let i = 0; i < palmMatrices.length; i++) trunks.setMatrixAt(i, palmMatrices[i]);
    trunks.instanceMatrix.needsUpdate = true;

    const crownGeom = new THREE.DodecahedronGeometry(2.35, 0);
    crownGeom.scale(1.15, 0.56, 1.15);
    const crownMat = new THREE.MeshStandardMaterial({ color: 0x4b6944, roughness: 0.88, metalness: 0.02 });
    const crowns = new THREE.InstancedMesh(crownGeom, crownMat, crownMatrices.length);
    crowns.castShadow = true;
    crowns.receiveShadow = true;
    for (let i = 0; i < crownMatrices.length; i++) crowns.setMatrixAt(i, crownMatrices[i]);
    crowns.instanceMatrix.needsUpdate = true;

    group.add(trunks, crowns);
  }

  if (poleMatrices.length > 0) {
    const poleGeom = new THREE.CylinderGeometry(0.08, 0.13, 8.8, 5);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x868d94, roughness: 0.52, metalness: 0.65 });
    const poles = new THREE.InstancedMesh(poleGeom, poleMat, poleMatrices.length);
    for (let i = 0; i < poleMatrices.length; i++) poles.setMatrixAt(i, poleMatrices[i]);
    poles.instanceMatrix.needsUpdate = true;

    const lampGeom = new THREE.BoxGeometry(0.65, 0.22, 0.38);
    lampMat = new THREE.MeshStandardMaterial({
      color: 0xd8dce0,
      emissive: new THREE.Color(0xffd28a),
      emissiveIntensity: 0.0,
      roughness: 0.35,
      metalness: 0.2,
    });
    const lamps = new THREE.InstancedMesh(lampGeom, lampMat, lampMatrices.length);
    lamps.userData.skipGtao = true;
    for (let i = 0; i < lampMatrices.length; i++) lamps.setMatrixAt(i, lampMatrices[i]);
    lamps.instanceMatrix.needsUpdate = true;

    group.add(poles, lamps);
  }

  return {
    group,
    palmCount: palmMatrices.length,
    poleCount: poleMatrices.length,
    setNightFactor(val) {
      if (lampMat) {
        const nf = Math.max(0, Math.min(1, Number(val) || 0));
        lampMat.emissiveIntensity = nf > 0.2 ? nf * 2.2 : 0.0;
      }
    },
  };
}

/**
 * Normal-blended expanding desert dust shockwave ring for ground/building hits.
 */
export function createGroundDustSystem() {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  const rings = [];

  function addImpactRing({ origin, startTimeS = 0, durationS = 4.2, maxRadius = 46, colorHex = 0x9d8d76 }) {
    const geom = new THREE.RingGeometry(0.62, 1.0, 32);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(origin.x, origin.y + 0.9, origin.z);
    mesh.visible = false;
    mesh.renderOrder = 11;
    group.add(mesh);
    rings.push({ mesh, mat, startTimeS, durationS, maxRadius });
  }

  function updateAtSimTime(simTimeS) {
    for (const r of rings) {
      const age = simTimeS - r.startTimeS;
      if (age < 0 || age > r.durationS) {
        r.mesh.visible = false;
        continue;
      }
      const u = age / r.durationS;
      const sc = 4 + r.maxRadius * Math.pow(u, 0.55);
      r.mesh.visible = true;
      r.mesh.scale.set(sc, 1, sc);
      r.mat.opacity = Math.sin(Math.min(1, u * 4) * Math.PI * 0.5) * Math.pow(1 - u, 1.5) * 0.42;
    }
  }

  function clear() {
    for (const r of rings) {
      r.mesh.geometry.dispose();
      r.mat.dispose();
      group.remove(r.mesh);
    }
    rings.length = 0;
  }

  return { group, addImpactRing, updateAtSimTime, clear };
}

let _sharedSmokeTex = null;

function getProceduralSmokeTexture() {
  if (_sharedSmokeTex) return _sharedSmokeTex;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size * 0.5;
  const cy = size * 0.5;

  // Layered soft off-center radial clouds for organic non-spherical silhouette
  const blobs = [
    [0, 0, 56, 0.52],
    [-12, -8, 38, 0.34],
    [14, -6, 36, 0.32],
    [-6, 13, 34, 0.28],
    [10, 12, 32, 0.26],
  ];
  ctx.clearRect(0, 0, size, size);
  for (const [ox, oy, r, a] of blobs) {
    const g = ctx.createRadialGradient(cx + ox, cy + oy, r * 0.08, cx + ox, cy + oy, r);
    g.addColorStop(0, `rgba(255,255,255,${a})`);
    g.addColorStop(0.55, `rgba(235,235,235,${a * 0.45})`);
    g.addColorStop(1, 'rgba(220,220,220,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx + ox, cy + oy, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.userData.shared = true;
  _sharedSmokeTex = tex;
  return tex;
}

/**
 * Normal-blended volumetric smoke & dust plume system driven by simulation time
 * and real ERA5 wind vectors (`depthWrite: false`, `THREE.NormalBlending` so
 * smoke darkens/greys out the scene realistically instead of glowing).
 */
export function createSmokePlumeSystem() {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  const tex = getProceduralSmokeTexture();
  const emitters = [];

  function addEmitter({
    origin,
    windVec = new THREE.Vector3(6, 0, -2),
    startTimeS = 0,
    durationS = Infinity,
    puffCount = 14,
    lifetimeS = 7.5,
    baseScale = 22,
    maxScale = 85,
    riseSpeed = 12,
    colorHex = 0x5c5a56,
    maxOpacity = 0.42,
    burst = false,
  }) {
    const sprites = [];
    for (let i = 0; i < puffCount; i++) {
      const mat = new THREE.SpriteMaterial({
        map: tex,
        color: colorHex,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        blending: THREE.NormalBlending,
      });
      const sp = new THREE.Sprite(mat);
      sp.visible = false;
      sp.renderOrder = 14;
      group.add(sp);
      // Deterministic pseudo-random offsets per puff
      const seed = (i + 1) * 1.6180339;
      sprites.push({
        sprite: sp,
        phase: i / puffCount,
        jitterX: Math.sin(seed * 17.3) * 0.65,
        jitterY: Math.cos(seed * 11.7) * 0.45,
        jitterZ: Math.sin(seed * 23.1) * 0.65,
        rotSpeed: (i % 2 === 0 ? 1 : -1) * (0.18 + (i % 5) * 0.05),
      });
    }
    emitters.push({
      origin: origin.clone(),
      windVec: windVec.clone(),
      startTimeS,
      durationS,
      lifetimeS,
      baseScale,
      maxScale,
      riseSpeed,
      maxOpacity,
      burst,
      sprites,
    });
  }

  function updateAtSimTime(simTimeS) {
    for (const em of emitters) {
      const elapsed = simTimeS - em.startTimeS;
      if (elapsed < 0) {
        for (const p of em.sprites) p.sprite.visible = false;
        continue;
      }

      for (const p of em.sprites) {
        let age;
        if (em.burst) {
          age = elapsed - p.phase * 0.45;
          if (age < 0 || age > em.lifetimeS) {
            p.sprite.visible = false;
            continue;
          }
        } else {
          if (elapsed > em.durationS + em.lifetimeS) {
            p.sprite.visible = false;
            continue;
          }
          const tCycle = elapsed + p.phase * em.lifetimeS;
          age = tCycle % em.lifetimeS;
          // Hide puffs that haven't genuinely spawned yet after startTimeS
          if (elapsed < (1 - p.phase) * em.lifetimeS && tCycle < em.lifetimeS) {
            // Smoothly ramp in initial puffs
            age = Math.min(age, elapsed);
          }
        }

        const u = Math.max(0, Math.min(1, age / em.lifetimeS));
        const sp = p.sprite;
        sp.visible = true;

        // Parabolic wind drift + thermal buoyancy rise
        const driftFactor = em.burst ? age * 0.85 : age * (0.55 + 0.45 * u);
        const rise = em.burst
          ? age * em.riseSpeed * (1 - 0.55 * u) + p.jitterY * em.baseScale * (0.6 + u)
          : age * em.riseSpeed;
        const spread = em.baseScale * (0.35 + u * 1.15);

        sp.position.set(
          em.origin.x + em.windVec.x * driftFactor + p.jitterX * spread,
          em.origin.y + rise,
          em.origin.z + em.windVec.z * driftFactor + p.jitterZ * spread,
        );

        const sc = em.baseScale + (em.maxScale - em.baseScale) * Math.pow(u, 0.72);
        sp.scale.set(sc, sc, 1);
        sp.material.rotation = age * p.rotSpeed + p.phase * Math.PI * 2;

        // Smooth fade-in then long natural dissipation
        const fadeIn = Math.min(1, u / 0.14);
        const fadeOut = Math.pow(1 - u, 1.45);
        sp.material.opacity = fadeIn * fadeOut * em.maxOpacity;
      }
    }
  }

  function clear() {
    for (const em of emitters) {
      for (const p of em.sprites) {
        p.sprite.material.dispose();
        group.remove(p.sprite);
      }
    }
    emitters.length = 0;
  }

  return { group, addEmitter, updateAtSimTime, clear };
}

/**
 * Modern C2 animated wind-streamline ribbons (replaces dated ArrowHelper cones).
 * Each altitude band renders 3 parallel translucent flow ribbons with animated
 * pulse waves drifting along the ERA5 wind vector.
 */
export function createWindStreamlines(windProfile, anchorE, anchorN, enuToThree) {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  const uniforms = {
    uTime: { value: 0 },
    uColor: { value: new THREE.Color(0x6fd9ff) },
  };

  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying float vPhase;
      attribute float aPhase;
      void main() {
        vUv = uv;
        vPhase = aPhase;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uColor;
      varying vec2 vUv;
      varying float vPhase;
      void main() {
        // Longitudinal tapered envelope + traveling C2 flow pulse
        float along = vUv.x;
        float across = abs(vUv.y - 0.5) * 2.0;
        float edgeFade = 1.0 - smoothstep(0.15, 1.0, across);
        float endsFade = smoothstep(0.0, 0.16, along) * smoothstep(1.0, 0.84, along);
        float flow = fract(along * 2.2 - uTime * 0.48 + vPhase);
        float pulse = smoothstep(0.0, 0.55, flow) * smoothstep(1.0, 0.72, flow);
        float chevron = smoothstep(0.76, 0.96, along) * (1.0 - smoothstep(0.0, 0.85, across + (1.0 - along) * 1.4));
        float alpha = (0.14 + pulse * 0.44 + chevron * 0.35) * edgeFade * endsFade;
        vec3 col = mix(uColor * 0.85, vec3(0.92, 0.98, 1.0), pulse * 0.48 + chevron * 0.3);
        gl_FragColor = vec4(col, alpha * 0.72);
      }
    `,
  });

  const positions = [];
  const uvs = [];
  const phases = [];
  const indices = [];
  let bandIdx = 0;

  for (const wp of windProfile || []) {
    const originV = enuToThree([anchorE, anchorN, wp.upM]);
    const dir = enuToThree(wp.windEnuMps);
    const spd = dir.length();
    if (spd < 0.05) continue;
    dir.normalize();
    const len = Math.min(1050, Math.max(240, spd * 86));
    const side = new THREE.Vector3(-dir.z, 0, dir.x).normalize();
    const ribbonHalfW = 4.2;

    // 3 staggered parallel ribbons per altitude band for readable volume
    const offsets = [-115, 0, 115];
    for (let k = 0; k < offsets.length; k++) {
      const lateral = offsets[k];
      const stagger = (k - 1) * 70;
      const start = originV.clone()
        .addScaledVector(side, lateral)
        .addScaledVector(dir, -len * 0.35 + stagger);
      const end = start.clone().addScaledVector(dir, len);
      const baseV = positions.length / 3;
      const ph = ((bandIdx * 0.31 + k * 0.37) % 1.0);
      positions.push(
        start.x - side.x * ribbonHalfW, start.y, start.z - side.z * ribbonHalfW,
        start.x + side.x * ribbonHalfW, start.y, start.z + side.z * ribbonHalfW,
        end.x + side.x * ribbonHalfW, end.y, end.z + side.z * ribbonHalfW,
        end.x - side.x * ribbonHalfW, end.y, end.z - side.z * ribbonHalfW,
      );
      uvs.push(0, 0, 0, 1, 1, 1, 1, 0);
      phases.push(ph, ph, ph, ph);
      indices.push(baseV, baseV + 1, baseV + 2, baseV, baseV + 2, baseV + 3);
    }
    bandIdx++;
  }

  if (positions.length > 0) {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geom.setAttribute('aPhase', new THREE.Float32BufferAttribute(phases, 1));
    geom.setIndex(indices);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.userData.skipGtao = true;
    mesh.renderOrder = 6;
    group.add(mesh);
  }

  return {
    group,
    update(timeSec) {
      uniforms.uTime.value = timeSec;
    },
  };
}

/**
 * Modern C2 Radar LOS coverage fan: soft translucent radial sweep fill + crisp
 * perimeter ring (replaces raw CAD wireframe spokes).
 */
export function createRadarCoverageOverlay(radarPos, ringPts, colorHex = 0x58d5ff) {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  if (!Array.isArray(ringPts) || ringPts.length < 3) return group;

  const verts = [];
  const rads = [];
  const indices = [];
  verts.push(radarPos.x, radarPos.y + 1.2, radarPos.z);
  rads.push(0.0);
  for (let i = 0; i < ringPts.length; i++) {
    const p = ringPts[i];
    verts.push(p.x, p.y + 1.2, p.z);
    rads.push(1.0);
  }
  for (let i = 0; i < ringPts.length; i++) {
    const next = (i + 1) % ringPts.length;
    indices.push(0, 1 + i, 1 + next);
  }

  const fanGeom = new THREE.BufferGeometry();
  fanGeom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  fanGeom.setAttribute('aRad', new THREE.Float32BufferAttribute(rads, 1));
  fanGeom.setIndex(indices);

  const fanMat = new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(colorHex) } },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute float aRad;
      varying float vRad;
      void main() {
        vRad = aRad;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      varying float vRad;
      void main() {
        float rim = smoothstep(0.84, 1.0, vRad);
        float core = 1.0 - smoothstep(0.0, 0.28, vRad);
        float alpha = 0.032 + rim * 0.14 + core * 0.05;
        gl_FragColor = vec4(uColor, alpha);
      }
    `,
  });
  const fanMesh = new THREE.Mesh(fanGeom, fanMat);
  fanMesh.userData.skipGtao = true;
  fanMesh.renderOrder = 3;
  group.add(fanMesh);

  const closedRing = [...ringPts, ringPts[0]];
  const ringLine = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(closedRing),
    new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.72 }),
  );
  ringLine.renderOrder = 4;
  group.add(ringLine);

  return group;
}

/**
 * Engineered concrete tactical pad + perimeter curb + corner bollards so
 * Radar and Launcher 3D stations sit grounded rather than floating on terrain.
 */
export function createTacticalSitePad(pos, opts = {}) {
  const radius = opts.radius ?? 22;
  const accentHex = opts.accentColor ?? 0x58d5ff;
  const group = new THREE.Group();
  group.position.set(pos.x, pos.y + 0.35, pos.z);

  const padGeom = new THREE.CylinderGeometry(radius, radius + 1.4, 0.7, 24);
  const padMat = new THREE.MeshStandardMaterial({ color: 0x7e7c75, roughness: 0.92, metalness: 0.04 });
  const pad = new THREE.Mesh(padGeom, padMat);
  pad.receiveShadow = true;
  pad.castShadow = false;
  group.add(pad);

  const ringGeom = new THREE.RingGeometry(radius - 1.3, radius - 0.55, 32);
  ringGeom.rotateX(-Math.PI / 2);
  const ringMat = new THREE.MeshBasicMaterial({
    color: accentHex,
    transparent: true,
    opacity: 0.55,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const ring = new THREE.Mesh(ringGeom, ringMat);
  ring.position.y = 0.42;
  ring.userData.skipGtao = true;
  group.add(ring);

  // 8 perimeter concrete blast bollards
  const bollardGeom = new THREE.BoxGeometry(1.1, 1.35, 1.1);
  const bollardMat = new THREE.MeshStandardMaterial({ color: 0x9b968c, roughness: 0.90, metalness: 0.05 });
  const bollards = new THREE.InstancedMesh(bollardGeom, bollardMat, 8);
  const dummy = new THREE.Object3D();
  for (let i = 0; i < 8; i++) {
    const ang = (i / 8) * Math.PI * 2;
    dummy.position.set(Math.cos(ang) * (radius - 1.1), 0.95, Math.sin(ang) * (radius - 1.1));
    dummy.rotation.set(0, -ang, 0);
    dummy.updateMatrix();
    bollards.setMatrixAt(i, dummy.matrix);
  }
  bollards.instanceMatrix.needsUpdate = true;
  bollards.castShadow = true;
  bollards.receiveShadow = true;
  group.add(bollards);

  return group;
}

/**
 * Ground blast scorch / crater decal system revealed at fragment impact time.
 */
export function createScorchDecalSystem() {
  const group = new THREE.Group();
  group.userData.skipGtao = true;
  const decals = [];
  let sharedTex = null;

  function getScorchTex() {
    if (sharedTex) return sharedTex;
    const size = 96;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const c = size * 0.5;
    const g = ctx.createRadialGradient(c, c, 2, c, c, c);
    g.addColorStop(0.0, 'rgba(24, 21, 18, 0.82)');
    g.addColorStop(0.38, 'rgba(42, 36, 30, 0.52)');
    g.addColorStop(0.72, 'rgba(84, 72, 56, 0.22)');
    g.addColorStop(1.0, 'rgba(84, 72, 56, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    sharedTex = new THREE.CanvasTexture(canvas);
    sharedTex.colorSpace = THREE.SRGBColorSpace;
    sharedTex.userData.shared = true;
    return sharedTex;
  }

  function addScorch({ origin, startTimeS = 0, radius = 14 }) {
    const geom = new THREE.PlaneGeometry(radius * 2, radius * 2);
    geom.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: getScorchTex(),
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.set(origin.x, origin.y + 0.52, origin.z);
    mesh.visible = false;
    mesh.renderOrder = 5;
    group.add(mesh);
    decals.push({ mesh, startTimeS });
  }

  function updateAtSimTime(simTimeS) {
    for (const d of decals) {
      d.mesh.visible = simTimeS >= d.startTimeS;
    }
  }

  function clear() {
    for (const d of decals) {
      d.mesh.geometry.dispose();
      d.mesh.material.dispose();
      group.remove(d.mesh);
    }
    decals.length = 0;
  }

  return { group, addScorch, updateAtSimTime, clear };
}

/**
 * Lightweight GPU-instanced Riyadh highway & arterial traffic flow (3 draw calls total:
 * vehicle bodies, warm headlights, red taillights). Drives smoothly along right-hand lanes
 * and lights up headlights/taillights automatically in Dusk & Night modes.
 */
export function createTrafficFlowLayer(roads, opts = {}) {
  const maxVehicles = opts.maxVehicles ?? 140;
  const lanes = [];

  for (const road of roads || []) {
    const pts = road.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    const { roadClass, halfW } = classifyRoadSpec(road, 5.6);
    if (roadClass < 1 && lanes.length > 40) continue;

    // Build cumulative arc-length polyline in Three.js coords
    const poly = [];
    let totalLen = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = new THREE.Vector3(pts[i][0], pts[i][2] + 0.95, -pts[i][1]);
      if (i > 0) totalLen += p.distanceTo(poly[i - 1].pos);
      poly.push({ pos: p, dist: totalLen });
    }
    if (totalLen < 90) continue;
    const laneOffset = roadClass >= 2 ? halfW * 0.45 : halfW * 0.34;
    const speedMps = roadClass >= 2 ? 26 : (roadClass === 1 ? 17 : 11);
    lanes.push({ poly, totalLen, laneOffset, speedMps });
  }

  const group = new THREE.Group();
  if (lanes.length === 0) {
    return { group, count: 0, update() {}, setNightFactor() {} };
  }

  const vehicles = [];
  const palette = [0xe8e6e1, 0xcfd4d8, 0x3b4048, 0x5c646c, 0xa89f92, 0x2a333e];
  const count = Math.min(maxVehicles, lanes.length * 3);
  for (let i = 0; i < count; i++) {
    const lane = lanes[i % lanes.length];
    const dirSign = (i % 2 === 0) ? 1 : -1;
    vehicles.push({
      lane,
      dirSign,
      phase: ((i * 0.371) % 1.0),
      speed: lane.speedMps * (0.82 + ((i * 19) % 10) * 0.036),
      color: new THREE.Color(palette[i % palette.length]),
    });
  }

  const bodyGeom = new THREE.BoxGeometry(1.9, 1.45, 4.4);
  const bodyMat = new THREE.MeshStandardMaterial({ roughness: 0.42, metalness: 0.35 });
  const bodyInst = new THREE.InstancedMesh(bodyGeom, bodyMat, vehicles.length);
  bodyInst.castShadow = true;
  bodyInst.receiveShadow = true;
  for (let i = 0; i < vehicles.length; i++) bodyInst.setColorAt(i, vehicles[i].color);
  if (bodyInst.instanceColor) bodyInst.instanceColor.needsUpdate = true;

  const headGeom = new THREE.BoxGeometry(1.5, 0.35, 0.35);
  const headMat = new THREE.MeshStandardMaterial({
    color: 0xfff4d6,
    emissive: new THREE.Color(0xfff1c9),
    emissiveIntensity: 0.15,
    roughness: 0.25,
  });
  const headInst = new THREE.InstancedMesh(headGeom, headMat, vehicles.length);
  headInst.userData.skipGtao = true;

  const tailGeom = new THREE.BoxGeometry(1.5, 0.32, 0.3);
  const tailMat = new THREE.MeshStandardMaterial({
    color: 0xd92638,
    emissive: new THREE.Color(0xff2a3c),
    emissiveIntensity: 0.2,
    roughness: 0.3,
  });
  const tailInst = new THREE.InstancedMesh(tailGeom, tailMat, vehicles.length);
  tailInst.userData.skipGtao = true;

  group.add(bodyInst, headInst, tailInst);

  const dummy = new THREE.Object3D();
  const pTmp = new THREE.Vector3();
  const dirTmp = new THREE.Vector3();

  function samplePoly(poly, totalLen, dist) {
    const d = ((dist % totalLen) + totalLen) % totalLen;
    let lo = 0, hi = poly.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (poly[mid].dist <= d) lo = mid;
      else hi = mid;
    }
    const a = poly[lo], b = poly[hi];
    const span = Math.max(1e-4, b.dist - a.dist);
    const t = (d - a.dist) / span;
    pTmp.lerpVectors(a.pos, b.pos, t);
    dirTmp.subVectors(b.pos, a.pos).normalize();
  }

  function update(timeSec) {
    const t = Number(timeSec) || 0;
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      const travel = v.phase * v.lane.totalLen + t * v.speed * v.dirSign;
      samplePoly(v.lane.poly, v.lane.totalLen, travel);
      if (v.dirSign < 0) dirTmp.negate();
      // Right-hand side lane offset (Saudi Arabia RHT)
      const rightX = -dirTmp.z;
      const rightZ = dirTmp.x;
      const px = pTmp.x + rightX * v.lane.laneOffset;
      const py = pTmp.y;
      const pz = pTmp.z + rightZ * v.lane.laneOffset;
      const yaw = Math.atan2(dirTmp.x, dirTmp.z);

      dummy.position.set(px, py + 0.72, pz);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      bodyInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(px + dirTmp.x * 2.25, py + 0.68, pz + dirTmp.z * 2.25);
      dummy.updateMatrix();
      headInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(px - dirTmp.x * 2.25, py + 0.72, pz - dirTmp.z * 2.25);
      dummy.updateMatrix();
      tailInst.setMatrixAt(i, dummy.matrix);
    }
    bodyInst.instanceMatrix.needsUpdate = true;
    headInst.instanceMatrix.needsUpdate = true;
    tailInst.instanceMatrix.needsUpdate = true;
  }

  update(0);

  return {
    group,
    count: vehicles.length,
    update,
    setNightFactor(val) {
      const nf = Math.max(0, Math.min(1, Number(val) || 0));
      headMat.emissiveIntensity = nf > 0.15 ? 0.4 + nf * 2.6 : 0.15;
      tailMat.emissiveIntensity = nf > 0.15 ? 0.5 + nf * 2.2 : 0.2;
    },
  };
}

/**
 * Minimal Anduril-Lattice-style 3D projected HTML callout pins with thin vertical
 * leader lines for key tactical entities (RADAR, LAUNCHER, THREAT, INTERCEPTOR, INTERCEPT).
 */
export function createTacticalCalloutManager(viewportEl) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:12;overflow:hidden;';
  viewportEl.appendChild(overlay);

  const pins = new Map();
  let visible = true;
  const proj = new THREE.Vector3();

  function setPin(id, { label, sub = '', color = '#58d5ff', worldPos = null, active = true }) {
    let rec = pins.get(id);
    if (!rec) {
      const el = document.createElement('div');
      el.style.cssText =
        'position:absolute;transform:translate(-50%,-100%);display:none;flex-direction:column;align-items:center;' +
        'font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:10px;line-height:1.25;white-space:nowrap;';
      el.innerHTML =
        '<div class="pin-box" style="background:rgba(9,17,25,0.84);border:1px solid;border-radius:5px;padding:2px 6px;backdrop-filter:blur(6px);box-shadow:0 4px 12px rgba(0,0,0,0.4);">' +
        '<div class="pin-lbl" style="font-weight:600;letter-spacing:0.06em;"></div>' +
        '<div class="pin-sub" style="font-size:9px;color:#9eb5c6;"></div>' +
        '</div>' +
        '<div class="pin-stem" style="width:1px;height:18px;opacity:0.75;"></div>';
      overlay.appendChild(el);
      rec = {
        el,
        box: el.querySelector('.pin-box'),
        lbl: el.querySelector('.pin-lbl'),
        subEl: el.querySelector('.pin-sub'),
        stem: el.querySelector('.pin-stem'),
        worldPos: new THREE.Vector3(),
        active: false,
      };
      pins.set(id, rec);
    }
    rec.box.style.borderColor = color;
    rec.lbl.style.color = color;
    rec.stem.style.background = color;
    rec.lbl.textContent = label;
    rec.subEl.textContent = sub;
    rec.subEl.style.display = sub ? 'block' : 'none';
    rec.active = Boolean(active && worldPos);
    if (worldPos) rec.worldPos.copy(worldPos);
  }

  function update(camera) {
    if (!visible) {
      overlay.style.display = 'none';
      return;
    }
    overlay.style.display = 'block';
    const w = window.innerWidth;
    const h = window.innerHeight;
    const placed = [];
    for (const rec of pins.values()) {
      if (!rec.active) {
        rec.el.style.display = 'none';
        continue;
      }
      proj.copy(rec.worldPos).project(camera);
      if (proj.z < -1 || proj.z > 1) {
        rec.el.style.display = 'none';
        continue;
      }
      const sx = (proj.x * 0.5 + 0.5) * w;
      let sy = (-proj.y * 0.5 + 0.5) * h;
      if (sx < 40 || sx > w - 40 || sy < 40 || sy > h - 80) {
        rec.el.style.display = 'none';
        continue;
      }
      // Nudge vertically if another visible pin occupies the same screen neighborhood
      for (const prev of placed) {
        if (Math.abs(sx - prev.x) < 115 && Math.abs(sy - prev.y) < 42) {
          sy = prev.y - 44;
        }
      }
      placed.push({ x: sx, y: sy });
      rec.el.style.display = 'flex';
      rec.el.style.left = `${sx.toFixed(1)}px`;
      rec.el.style.top = `${sy.toFixed(1)}px`;
    }
  }

  return {
    setPin,
    update,
    setVisible(flag) {
      visible = Boolean(flag);
      overlay.style.display = visible ? 'block' : 'none';
    },
    clear() {
      for (const rec of pins.values()) rec.active = false;
    },
  };
}

/**
 * One-click 60 FPS WebM debrief clip recorder using native MediaRecorder.
 */
export function createCanvasRecorder(canvas, btnEl) {
  if (!canvas || !btnEl || typeof MediaRecorder === 'undefined' || !canvas.captureStream) {
    if (btnEl) btnEl.style.display = 'none';
    return { isRecording: () => false };
  }
  let recorder = null;
  let chunks = [];

  btnEl.addEventListener('click', () => {
    if (recorder && recorder.state === 'recording') {
      recorder.stop();
      return;
    }
    try {
      const stream = canvas.captureStream(60);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
        ? 'video/webm;codecs=vp9'
        : 'video/webm';
      recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
      chunks = [];
      recorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) chunks.push(e.data); };
      recorder.onstop = () => {
        btnEl.textContent = '● Rec';
        btnEl.classList.remove('active');
        const blob = new Blob(chunks, { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `emad-debrief-${Date.now()}.webm`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      };
      recorder.start();
      btnEl.textContent = '■ Stop';
      btnEl.classList.add('active');
    } catch (err) {
      console.warn('[recorder] Unable to start capture:', err);
    }
  });

  return { isRecording: () => Boolean(recorder && recorder.state === 'recording') };
}
