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

export function createBuildingMaterial(options = {}) {
  const opacity = options.opacity ?? 0.9;
  const colorMode = options.colorMode ?? 0;
  const uniforms = {
    uColorMode: { value: colorMode },
    uSelectedBuildingId: { value: -1.0 },
  };
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.72,
    metalness: 0.1,
    transparent: opacity < 0.99,
    opacity,
    side: THREE.DoubleSide,
  });
  mat.userData.buildingUniforms = uniforms;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uColorMode = uniforms.uColorMode;
    shader.uniforms.uSelectedBuildingId = uniforms.uSelectedBuildingId;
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
        float groundAo = mix(0.68, 1.0, smoothstep(0.0, 9.5, hAbove));

        vec3 baseTint;
        if (uColorMode < 0.5) {
          vec3 wallCol = vec3(0.40, 0.49, 0.58);
          vec3 roofCol = vec3(0.51, 0.59, 0.67);
          baseTint = isRoof ? roofCol : wallCol;
          if (!isRoof) {
            float floorFrac = fract(hAbove / 3.3);
            float bayFrac = fract(wallU / 2.8);
            float slab = step(floorFrac, 0.16);
            float mullion = step(bayFrac, 0.14);
            float isPane = (1.0 - slab) * (1.0 - mullion);
            baseTint = mix(baseTint * 0.92, baseTint * 0.72, isPane * 0.75);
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
          baseTint = vec3(0.36, 0.44, 0.52);
        }

        baseTint *= groundAo;
        float selected = 1.0 - step(0.25, abs(bIdx - uSelectedBuildingId));
        diffuseColor.rgb = mix(baseTint, vec3(1.0, 0.62, 0.25), selected * 0.78);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (vBuildingAttr.z >= -0.5 && uColorMode < 0.5) {
          float fh = clamp(vWorldPos.y - vBuildingAttr.x, 0.0, max(vBuildingAttr.y, 1.0));
          float fIdx = floor(fh / 3.3);
          float bBay = floor(vBuildingAttr.z / 2.8);
          float fFrac = fract(fh / 3.3);
          float bFrac = fract(vBuildingAttr.z / 2.8);
          float win = step(0.24, fFrac) * step(fFrac, 0.84) * step(0.20, bFrac) * step(bFrac, 0.86);
          float lit = step(0.76, bldgHash(vec3(vBuildingAttr.w, fIdx, bBay)));
          totalEmissiveRadiance += vec3(0.96, 0.68, 0.32) * (win * lit * 0.55);
        }
        float selGlow = 1.0 - step(0.25, abs(vBuildingAttr.w - uSelectedBuildingId));
        totalEmissiveRadiance += vec3(0.45, 0.22, 0.04) * selGlow;`,
      );
  };
  return { material: mat, uniforms };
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

  let edgeLines = null;
  if (parsed.edgePositions && parsed.edgePositions.length > 0) {
    const edgeGeom = new THREE.BufferGeometry();
    edgeGeom.setAttribute('position', new THREE.BufferAttribute(parsed.edgePositions, 3));
    const edgeMat = new THREE.LineBasicMaterial({
      color: options.edgeColor ?? 0x9ec5e6,
      transparent: true,
      opacity: options.edgeOpacity ?? 0.24,
    });
    edgeLines = new THREE.LineSegments(edgeGeom, edgeMat);
    group.add(edgeLines);
  }

  return {
    group,
    mesh,
    edgeLines,
    metadata: parsed.metadata,
    buildingCount: parsed.buildingCount,
    setColorMode(mode) {
      uniforms.uColorMode.value = Number(mode) || 0;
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

    // Normalize contour in (east, north)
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
