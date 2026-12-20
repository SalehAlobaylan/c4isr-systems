import * as THREE from 'three';

const MAGIC = 'EMADBLD1';

const PROVENANCE_CODE = {
  'source-tag': 0,
  'derived-from-levels': 1,
  levels: 1,
  'derived-from-ghs-obat': 2,
  'ghs-obat': 2,
  'synthetic/derived': 3,
  derived: 3,
};

export function provenanceCode(origin) {
  if (!origin) return 3;
  return PROVENANCE_CODE[String(origin).trim().toLowerCase()] ?? 3;
}

export function parseBuildingsBin(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 32) {
    throw new Error('Invalid EMADBLD1 buffer');
  }
  const bytes = new Uint8Array(buffer);
  const magic = String.fromCharCode(...bytes.slice(0, 8));
  if (magic !== MAGIC) throw new Error(`Invalid EMADBLD1 magic: ${magic}`);
  const dv = new DataView(buffer);
  const version = dv.getUint32(8, true);
  if (version !== 1) throw new Error(`Unsupported EMADBLD1 version: ${version}`);
  const buildingCount = dv.getUint32(12, true);
  const vertexCount = dv.getUint32(16, true);
  const indexCount = dv.getUint32(20, true);
  const edgeVertexCount = dv.getUint32(24, true);
  const metaJsonLength = dv.getUint32(28, true);

  const provBytes = vertexCount + ((4 - (vertexCount % 4)) & 3);
  const expected =
    32 +
    vertexCount * 12 +
    vertexCount * 12 +
    vertexCount * 16 +
    provBytes +
    indexCount * 4 +
    edgeVertexCount * 12 +
    metaJsonLength;
  if (buffer.byteLength !== expected) {
    throw new Error(`EMADBLD1 size mismatch: expected ${expected}, got ${buffer.byteLength}`);
  }

  let off = 32;
  const positions = new Float32Array(buffer, off, vertexCount * 3);
  off += vertexCount * 12;
  const normals = new Float32Array(buffer, off, vertexCount * 3);
  off += vertexCount * 12;
  const attrs = new Float32Array(buffer, off, vertexCount * 4);
  off += vertexCount * 16;
  const provenance = new Uint8Array(buffer, off, vertexCount);
  off += provBytes;
  const indices = new Uint32Array(buffer, off, indexCount);
  off += indexCount * 4;
  const edgePositions = new Float32Array(buffer, off, edgeVertexCount * 3);
  off += edgeVertexCount * 12;
  const metaJson = new TextDecoder('utf-8').decode(new Uint8Array(buffer, off, metaJsonLength));
  const metadata = JSON.parse(metaJson);

  return {
    buildingCount,
    positions,
    normals,
    attrs,
    provenance,
    indices,
    edgePositions,
    metadata,
  };
}

/**
 * Architectural PBR building shader:
 * - Mode 0 (Realistic / Riyadh): per-building limestone/sandstone/travertine &
 *   modern glass-tower palette variation, floor slabs, mullions, rooftop deck/HVAC
 *   detail, deep ground contact AO, and `uNightFactor`-gated interior window glow.
 * - Mode 1 (Height): elevation ramp.
 * - Mode 2 (Provenance): OSM/GHS-OBAT/synthetic provenance color coding.
 */
export function createBuildingMaterial(options = {}) {
  const opacity = options.opacity ?? 1.0;
  const colorMode = options.colorMode ?? 0;
  const uniforms = {
    uColorMode: { value: colorMode },
    uSelectedBuildingId: { value: -1.0 },
    uNightFactor: { value: options.nightFactor ?? 0.0 },
  };
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.84,
    metalness: 0.06,
    transparent: opacity < 0.99,
    opacity,
    side: THREE.DoubleSide,
  });
  mat.userData.buildingUniforms = uniforms;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uColorMode = uniforms.uColorMode;
    shader.uniforms.uSelectedBuildingId = uniforms.uSelectedBuildingId;
    shader.uniforms.uNightFactor = uniforms.uNightFactor;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec4 aBuildingAttr;
        attribute float aProvenance;
        varying vec4 vBuildingAttr;
        varying float vProvenance;
        varying vec3 vWorldPos;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vBuildingAttr = aBuildingAttr;
        vProvenance = aProvenance;
        vWorldPos = position;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uColorMode;
        uniform float uSelectedBuildingId;
        uniform float uNightFactor;
        varying vec4 vBuildingAttr;
        varying float vProvenance;
        varying vec3 vWorldPos;
        float bldgHash(vec3 p) {
          p = fract(p * 0.3183099 + vec3(0.11, 0.17, 0.23));
          p *= 17.0;
          return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float bBase = vBuildingAttr.x;
        float bHeight = max(vBuildingAttr.y, 1.0);
        float wallU = vBuildingAttr.z;
        float bIdx = vBuildingAttr.w;
        bool isRoof = wallU < -0.5;
        float hAbove = clamp(vWorldPos.y - bBase, 0.0, bHeight);
        // Deep ground contact AO + subtle cornice/parapet AO near roofline
        float groundAo = mix(0.48, 1.0, smoothstep(0.0, 9.0, hAbove));
        float parapetAo = isRoof ? 1.0 : mix(0.82, 1.0, smoothstep(0.0, 1.6, bHeight - hAbove));
        float bldgGlassMask = 0.0;

        vec3 baseTint;
        if (uColorMode < 0.5) {
          float bRand = bldgHash(vec3(bIdx * 0.13, 1.7, 3.1));
          float bRand2 = bldgHash(vec3(bIdx * 0.29, 5.3, 2.1));
          // 3 distinct Riyadh architectural classes:
          // 0: Najdi villas/compounds (<13m), 1: mid-rise commercial (13-34m), 2: glass towers (>=34m)
          bool isVilla = bHeight < 13.0;
          bool isTower = bHeight >= 34.0;

          vec3 najdiLimestone = vec3(0.83, 0.77, 0.67);
          vec3 najdiSandstone = vec3(0.76, 0.68, 0.57);
          vec3 paleStucco     = vec3(0.86, 0.82, 0.75);
          vec3 travertine     = vec3(0.74, 0.70, 0.63);
          vec3 precastConc    = vec3(0.64, 0.62, 0.58);
          vec3 towerBronze    = vec3(0.30, 0.34, 0.39);
          vec3 towerTeal      = vec3(0.24, 0.36, 0.42);

          vec3 wallCol;
          vec3 roofCol;
          if (isVilla) {
            wallCol = mix(najdiLimestone, najdiSandstone, smoothstep(0.15, 0.70, bRand));
            wallCol = mix(wallCol, paleStucco, smoothstep(0.72, 0.96, bRand));
            roofCol = mix(vec3(0.74, 0.69, 0.60), vec3(0.66, 0.62, 0.55), bRand2);
          } else if (!isTower) {
            wallCol = mix(travertine, precastConc, smoothstep(0.25, 0.80, bRand));
            roofCol = mix(vec3(0.60, 0.58, 0.54), vec3(0.50, 0.50, 0.49), bRand2);
          } else {
            wallCol = mix(towerBronze, towerTeal, smoothstep(0.25, 0.75, bRand));
            roofCol = vec3(0.36, 0.39, 0.43);
          }

          // Dusk/night atmospheric harmonization
          wallCol = mix(wallCol, wallCol * vec3(0.66, 0.75, 0.88), uNightFactor * 0.55);
          roofCol = mix(roofCol, roofCol * vec3(0.62, 0.70, 0.84), uNightFactor * 0.55);

          if (isRoof) {
            vec2 rCell = floor(vWorldPos.xz / (isVilla ? 3.8 : 5.2));
            float hvac = step(isVilla ? 0.90 : 0.82, bldgHash(vec3(bIdx, rCell.x, rCell.y)));
            float grain = bldgHash(vec3(floor(vWorldPos.x * 0.8), bIdx, floor(vWorldPos.z * 0.8)));
            baseTint = roofCol * (0.93 + grain * 0.10);
            baseTint = mix(baseTint, roofCol * 0.58, hvac * 0.68);
          } else if (isVilla) {
            // Najdi villa: solid masonry walls, recessed spaced windows, crisp parapet band
            float floorH = 3.4;
            float bayW = 4.6;
            float fFrac = fract(hAbove / floorH);
            float bFrac = fract(wallU / bayW);
            float winBand = step(0.36, fFrac) * step(fFrac, 0.76) * step(0.32, bFrac) * step(bFrac, 0.68);
            float isPane = winBand * step(2.0, hAbove) * step(hAbove, bHeight - 1.3);
            float parapetLip = step(bHeight - 0.85, hAbove);
            float stucco = bldgHash(vec3(floor(wallU * 0.45), floor(hAbove * 0.45), bIdx));
            baseTint = wallCol * (0.94 + stucco * 0.09);
            baseTint = mix(baseTint, wallCol * 1.07, parapetLip * 0.6);
            baseTint = mix(baseTint, vec3(0.22, 0.24, 0.26), isPane * 0.76);
            bldgGlassMask = isPane * 0.55;
          } else if (!isTower) {
            // Mid-rise commercial: travertine + horizontal sun-shading louvers & dark retail plinth
            float floorH = 3.6;
            float bayW = 3.4;
            float fFrac = fract(hAbove / floorH);
            float bFrac = fract(wallU / bayW);
            float louver = step(fFrac, 0.30);
            float mullion = step(bFrac, 0.22);
            float isPane = (1.0 - louver) * (1.0 - mullion) * step(3.6, hAbove) * step(hAbove, bHeight - 1.2);
            float plinth = 1.0 - step(3.6, hAbove);
            float stone = bldgHash(vec3(floor(wallU * 0.5), floor(hAbove * 0.5), bIdx));
            baseTint = wallCol * (0.94 + stone * 0.09);
            baseTint = mix(baseTint, wallCol * 0.62, plinth * 0.55);
            baseTint = mix(baseTint, vec3(0.18, 0.24, 0.30), isPane * 0.80);
            bldgGlassMask = isPane * 0.75;
          } else {
            // High-rise Riyadh tower: reflective curtain wall, spandrel bands & crown
            float floorH = 3.85;
            float bayW = 2.45;
            float fFrac = fract(hAbove / floorH);
            float bFrac = fract(wallU / bayW);
            float spandrel = step(fFrac, 0.20);
            float mullion = step(bFrac, 0.14);
            float crown = step(bHeight - 3.6, hAbove);
            float isPane = (1.0 - spandrel) * (1.0 - mullion) * step(3.8, hAbove) * (1.0 - crown);
            vec3 glassTint = mix(vec3(0.15, 0.23, 0.31), vec3(0.20, 0.26, 0.30), bRand2);
            baseTint = wallCol;
            baseTint = mix(baseTint, glassTint, isPane * 0.88);
            baseTint = mix(baseTint, vec3(0.24, 0.27, 0.31), crown * 0.75);
            bldgGlassMask = isPane;
          }
        } else if (uColorMode < 1.5) {
          float ht = clamp((bHeight - 6.0) / 54.0, 0.0, 1.0);
          baseTint = mix(vec3(0.24, 0.51, 0.66), vec3(0.95, 0.75, 0.32), ht);
          if (isRoof) baseTint *= 1.08;
        } else if (uColorMode < 2.5) {
          if (vProvenance < 0.5) baseTint = vec3(0.16, 0.76, 0.48);
          else if (vProvenance < 1.5) baseTint = vec3(0.22, 0.74, 0.95);
          else if (vProvenance < 2.5) baseTint = vec3(0.96, 0.65, 0.14);
          else baseTint = vec3(0.45, 0.53, 0.62);
        } else {
          baseTint = vec3(0.54, 0.52, 0.48);
        }

        baseTint *= groundAo * parapetAo;
        float selected = 1.0 - step(0.25, abs(bIdx - uSelectedBuildingId));
        diffuseColor.rgb = mix(baseTint, vec3(0.95, 0.56, 0.22), selected * 0.72);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        if (uColorMode < 0.5) {
          roughnessFactor = mix(0.90, 0.18, bldgGlassMask);
        }`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        if (uColorMode < 0.5) {
          metalnessFactor = mix(0.02, 0.36, bldgGlassMask);
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (vBuildingAttr.z >= -0.5 && uColorMode < 0.5 && uNightFactor > 0.05) {
          float bH = max(vBuildingAttr.y, 1.0);
          float fh = clamp(vWorldPos.y - vBuildingAttr.x, 0.0, bH);
          float floorH = bH >= 34.0 ? 3.85 : (bH < 13.0 ? 3.4 : 3.6);
          float bayW = bH >= 34.0 ? 2.45 : (bH < 13.0 ? 4.6 : 3.4);
          float fIdx = floor(fh / floorH);
          float bBay = floor(vBuildingAttr.z / bayW);
          float lit = step(bH < 13.0 ? 0.80 : 0.74, bldgHash(vec3(vBuildingAttr.w, fIdx, bBay)));
          totalEmissiveRadiance += vec3(0.96, 0.70, 0.36) * (bldgGlassMask * lit * 0.78 * uNightFactor);
        }
        float selGlow = 1.0 - step(0.25, abs(vBuildingAttr.w - uSelectedBuildingId));
        totalEmissiveRadiance += vec3(0.45, 0.22, 0.04) * selGlow;`,
      );
  };
  mat.customProgramCacheKey = () => 'emad-buildings-pbr-v3-riyadh';
  return { material: mat, uniforms };
}

/**
 * Build instanced Riyadh rooftop mechanical/architectural props (stairwell
 * penthouses, white fiberglass water tanks, galvanized HVAC chillers) using
 * per-building roof bounds computed from the geometry or metadata.
 * Costs only 3 GPU draw calls total and breaks the flat-box aerial silhouette.
 */
function buildRooftopPropsGroup(parsed) {
  const count = parsed.buildingCount || 0;
  if (count <= 0 || !parsed.positions || !parsed.attrs) return null;

  const pos = parsed.positions;
  const attrs = parsed.attrs;
  const vCount = pos.length / 3;

  // Compute exact roof bounding box per building from roof vertices (wallU < -0.5)
  const minX = new Float32Array(count).fill(Infinity);
  const maxX = new Float32Array(count).fill(-Infinity);
  const minZ = new Float32Array(count).fill(Infinity);
  const maxZ = new Float32Array(count).fill(-Infinity);
  const roofY = new Float32Array(count).fill(-Infinity);
  const bHeight = new Float32Array(count).fill(0);

  for (let v = 0; v < vCount; v++) {
    const wallU = attrs[v * 4 + 2];
    if (wallU >= -0.5) continue;
    const bIdx = Math.round(attrs[v * 4 + 3]);
    if (bIdx < 0 || bIdx >= count) continue;
    const x = pos[v * 3];
    const y = pos[v * 3 + 1];
    const z = pos[v * 3 + 2];
    if (x < minX[bIdx]) minX[bIdx] = x;
    if (x > maxX[bIdx]) maxX[bIdx] = x;
    if (z < minZ[bIdx]) minZ[bIdx] = z;
    if (z > maxZ[bIdx]) maxZ[bIdx] = z;
    if (y > roofY[bIdx]) roofY[bIdx] = y;
    bHeight[bIdx] = attrs[v * 4 + 1];
  }

  const penthouseMats = [];
  const tankMats = [];
  const hvacMats = [];
  const dummy = new THREE.Object3D();
  const maxPenthouses = 1100;
  const maxTanks = 1400;
  const maxHvacs = 1600;

  const hash01 = (n) => {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  };

  for (let i = 0; i < count; i++) {
    if (!Number.isFinite(minX[i]) || !Number.isFinite(roofY[i])) continue;
    const spanX = maxX[i] - minX[i];
    const spanZ = maxZ[i] - minZ[i];
    const minSpan = Math.min(spanX, spanZ);
    if (minSpan < 6.2) continue;

    const cx = (minX[i] + maxX[i]) * 0.5;
    const cz = (minZ[i] + maxZ[i]) * 0.5;
    const ry = roofY[i];
    const h = bHeight[i] || 10;
    const r1 = hash01(i * 1.13 + 0.7);
    const r2 = hash01(i * 2.37 + 1.9);
    const r3 = hash01(i * 3.71 + 4.3);

    // 1. Stairwell / mechanical penthouse (classic Najdi/Riyadh rooftop massing)
    if (penthouseMats.length < maxPenthouses && minSpan >= 8.2 && r1 > 0.22) {
      const pw = Math.min(spanX * 0.26, h >= 34 ? 7.2 : 4.4);
      const pd = Math.min(spanZ * 0.26, h >= 34 ? 6.4 : 3.8);
      const ph = h >= 34 ? 3.2 + r2 * 1.4 : 2.1 + r2 * 0.9;
      const ox = (r2 - 0.5) * Math.max(0, spanX * 0.34 - pw);
      const oz = (r3 - 0.5) * Math.max(0, spanZ * 0.34 - pd);
      dummy.position.set(cx + ox, ry + ph * 0.5 - 0.08, cz + oz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(pw, ph, pd);
      dummy.updateMatrix();
      penthouseMats.push(dummy.matrix.clone());
    }

    // 2. White cylindrical fiberglass water tanks (iconic on Riyadh villas & mid-rises)
    if (tankMats.length < maxTanks && h < 34 && r2 > 0.28) {
      const tRad = 0.72 + r3 * 0.26;
      const tH = 1.45 + r1 * 0.45;
      const ox = (r1 > 0.5 ? 1 : -1) * Math.min(spanX * 0.22, 3.8);
      const oz = (r3 > 0.5 ? 1 : -1) * Math.min(spanZ * 0.22, 3.8);
      dummy.position.set(cx + ox, ry + tH * 0.5 - 0.04, cz + oz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(tRad, tH, tRad);
      dummy.updateMatrix();
      tankMats.push(dummy.matrix.clone());
    }

    // 3. Galvanized HVAC / AC chiller boxes (1-2 per roof)
    if (hvacMats.length < maxHvacs && r3 > 0.18) {
      const numAc = minSpan > 15 ? 2 : 1;
      for (let k = 0; k < numAc && hvacMats.length < maxHvacs; k++) {
        const aw = 1.4 + hash01(i * 5.1 + k) * 1.5;
        const ad = 1.1 + hash01(i * 6.3 + k) * 1.2;
        const ah = 0.95 + hash01(i * 7.7 + k) * 0.65;
        const ox = (k === 0 ? -1 : 1) * Math.min(spanX * 0.20, 4.2) + (r2 - 0.5) * 1.4;
        const oz = (k === 0 ? 1 : -1) * Math.min(spanZ * 0.18, 3.6);
        dummy.position.set(cx + ox, ry + ah * 0.5 - 0.04, cz + oz);
        dummy.rotation.set(0, (k * Math.PI) * 0.5, 0);
        dummy.scale.set(aw, ah, ad);
        dummy.updateMatrix();
        hvacMats.push(dummy.matrix.clone());
      }
    }
  }

  const propGroup = new THREE.Group();
  const disposables = [];

  if (penthouseMats.length > 0) {
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ color: 0xc6bba8, roughness: 0.90, metalness: 0.03 });
    const inst = new THREE.InstancedMesh(geom, mat, penthouseMats.length);
    inst.castShadow = true;
    inst.receiveShadow = true;
    for (let i = 0; i < penthouseMats.length; i++) inst.setMatrixAt(i, penthouseMats[i]);
    inst.instanceMatrix.needsUpdate = true;
    propGroup.add(inst);
    disposables.push(geom, mat);
  }

  if (tankMats.length > 0) {
    const geom = new THREE.CylinderGeometry(1, 1, 1, 8);
    const mat = new THREE.MeshStandardMaterial({ color: 0xeae7e0, roughness: 0.72, metalness: 0.05 });
    const inst = new THREE.InstancedMesh(geom, mat, tankMats.length);
    inst.castShadow = true;
    inst.receiveShadow = true;
    for (let i = 0; i < tankMats.length; i++) inst.setMatrixAt(i, tankMats[i]);
    inst.instanceMatrix.needsUpdate = true;
    propGroup.add(inst);
    disposables.push(geom, mat);
  }

  if (hvacMats.length > 0) {
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ color: 0x8a9299, roughness: 0.56, metalness: 0.36 });
    const inst = new THREE.InstancedMesh(geom, mat, hvacMats.length);
    inst.castShadow = true;
    inst.receiveShadow = true;
    for (let i = 0; i < hvacMats.length; i++) inst.setMatrixAt(i, hvacMats[i]);
    inst.instanceMatrix.needsUpdate = true;
    propGroup.add(inst);
    disposables.push(geom, mat);
  }

  return { group: propGroup, disposables };
}

function finalizeBuildingGroup(parsed, options = {}) {
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(parsed.positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(parsed.normals, 3));
  geom.setAttribute('aBuildingAttr', new THREE.BufferAttribute(parsed.attrs, 4));
  const provFloat = new Float32Array(parsed.provenance.length);
  for (let i = 0; i < parsed.provenance.length; i++) provFloat[i] = parsed.provenance[i];
  geom.setAttribute('aProvenance', new THREE.BufferAttribute(provFloat, 1));
  if (parsed.indices && parsed.indices.length > 0) {
    geom.setIndex(new THREE.BufferAttribute(parsed.indices, 1));
  }
  geom.computeBoundingSphere();

  const { material, uniforms } = createBuildingMaterial(options);
  const mesh = new THREE.Mesh(geom, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;

  const group = new THREE.Group();
  group.add(mesh);

  const rooftopProps = options.rooftopProps !== false ? buildRooftopPropsGroup(parsed) : null;
  if (rooftopProps?.group) {
    group.add(rooftopProps.group);
  }

  let edgeLines = null;
  if (parsed.edgePositions && parsed.edgePositions.length > 0) {
    const edgeGeom = new THREE.BufferGeometry();
    edgeGeom.setAttribute('position', new THREE.BufferAttribute(parsed.edgePositions, 3));
    const edgeMat = new THREE.LineBasicMaterial({
      color: options.edgeColor ?? 0x5c646c,
      transparent: true,
      opacity: options.edgeOpacity ?? 0.08,
    });
    edgeLines = new THREE.LineSegments(edgeGeom, edgeMat);
    group.add(edgeLines);
  }

  return {
    group,
    mesh,
    edgeLines,
    rooftopPropsGroup: rooftopProps?.group ?? null,
    metadata: parsed.metadata,
    buildingCount: parsed.buildingCount,
    setColorMode(mode) {
      uniforms.uColorMode.value = Number(mode) || 0;
      if (rooftopProps?.group) {
        rooftopProps.group.visible = (Number(mode) || 0) < 0.5;
      }
    },
    setNightFactor(val) {
      uniforms.uNightFactor.value = Math.max(0, Math.min(1, Number(val) || 0));
    },
    setSelectedIndex(idx) {
      uniforms.uSelectedBuildingId.value = idx >= 0 ? idx : -1;
    },
    pickFromIntersection(hit) {
      if (!hit || hit.object !== mesh || !hit.face) return null;
      const idx = Math.round(geom.getAttribute('aBuildingAttr').getW(hit.face.a));
      return { index: idx, meta: parsed.metadata[idx] ?? null };
    },
    dispose() {
      geom.dispose();
      material.dispose();
      if (rooftopProps?.disposables) {
        for (const d of rooftopProps.disposables) d?.dispose?.();
      }
      if (edgeLines) {
        edgeLines.geometry.dispose();
        edgeLines.material.dispose();
      }
      group.clear();
    },
  };
}

export function buildBatchedBuildingsFromBin(buffer, options = {}) {
  const parsed = parseBuildingsBin(buffer);
  return finalizeBuildingGroup(parsed, options);
}

export function buildBatchedBuildingsFromJson(buildings, options = {}) {
  const posList = [];
  const normList = [];
  const attrList = [];
  const provList = [];
  const idxList = [];
  const edgeList = [];
  const meta = [];

  for (const b of buildings || []) {
    const ring = b.ring;
    if (!Array.isArray(ring) || ring.length < 4) continue;
    const y0 = Number(b.baseUp ?? 0);
    const h = Number(b.heightM ?? 10);
    if (!Number.isFinite(y0) || !Number.isFinite(h) || h <= 0.1) continue;
    const y1 = y0 + h;
    const bIdx = meta.length;
    const prov = provenanceCode(b.origin);

    const rawPts = ring.slice(0, -1).map((p) => new THREE.Vector2(p[0], p[1]));
    if (rawPts.length < 3) continue;
    if (THREE.ShapeUtils.isClockWise(rawPts)) rawPts.reverse();

    let wallU = 0;
    for (let i = 0; i < rawPts.length; i++) {
      const a = rawPts[i];
      const c = rawPts[(i + 1) % rawPts.length];
      const seg = Math.hypot(c.x - a.x, c.y - a.y);
      if (seg < 1e-4) continue;
      const nx = (c.y - a.y) / seg;
      const nz = (c.x - a.x) / seg;
      const baseV = posList.length / 3;
      posList.push(
        a.x, y0, -a.y,
        c.x, y0, -c.y,
        c.x, y1, -c.y,
        a.x, y1, -a.y,
      );
      for (let k = 0; k < 4; k++) normList.push(nx, 0, nz);
      attrList.push(
        y0, h, wallU, bIdx,
        y0, h, wallU + seg, bIdx,
        y0, h, wallU + seg, bIdx,
        y0, h, wallU, bIdx,
      );
      for (let k = 0; k < 4; k++) provList.push(prov);
      idxList.push(baseV, baseV + 1, baseV + 2, baseV, baseV + 2, baseV + 3);
      edgeList.push(a.x, y1 + 0.08, -a.y, c.x, y1 + 0.08, -c.y);
      wallU += seg;
    }

    const tris = THREE.ShapeUtils.triangulateShape(rawPts, []);
    for (const [ia, ib, ic] of tris) {
      const a = rawPts[ia];
      const p1 = rawPts[ib];
      const p2 = rawPts[ic];
      const baseV = posList.length / 3;
      posList.push(a.x, y1, -a.y, p1.x, y1, -p1.y, p2.x, y1, -p2.y);
      for (let k = 0; k < 3; k++) {
        normList.push(0, 1, 0);
        attrList.push(y0, h, -1.0, bIdx);
        provList.push(prov);
      }
      idxList.push(baseV, baseV + 1, baseV + 2);
    }

    let cx = 0;
    let cy = 0;
    for (const p of rawPts) {
      cx += p.x;
      cy += p.y;
    }
    cx /= rawPts.length;
    cy /= rawPts.length;
    meta.push({
      id: b.id ?? `b-${bIdx}`,
      cx,
      cy: y1,
      cz: -cy,
      h,
      base: y0,
      prov,
      area: Math.abs(THREE.ShapeUtils.area(rawPts)),
    });
  }

  return finalizeBuildingGroup(
    {
      buildingCount: meta.length,
      positions: new Float32Array(posList),
      normals: new Float32Array(normList),
      attrs: new Float32Array(attrList),
      provenance: new Uint8Array(provList),
      indices: new Uint32Array(idxList),
      edgePositions: new Float32Array(edgeList),
      metadata: meta,
    },
    options,
  );
}

export async function mountBuildingsLayer({
  buildingsUrl,
  headers,
  fallbackBuildings,
  targetGroup,
  options = {},
}) {
  if (buildingsUrl) {
    try {
      const res = await fetch(buildingsUrl, { headers });
      if (res.ok) {
        const handle = buildBatchedBuildingsFromBin(await res.arrayBuffer(), options);
        targetGroup.add(handle.group);
        return handle;
      }
    } catch {
      /* fall back to viewerContext JSON buildings */
    }
  }
  const handle = buildBatchedBuildingsFromJson(fallbackBuildings || [], options);
  if (handle.buildingCount > 0) {
    targetGroup.add(handle.group);
  }
  return handle;
}
