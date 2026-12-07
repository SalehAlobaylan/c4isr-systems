import { type Document } from '@gltf-transform/core';
import { Primitive } from '@gltf-transform/core';

export type TeamAccentPreset =
  | 'none'
  | 'missile_band'
  | 'aircraft_nav'
  | 'ground_beacon'
  | 'naval_nav';

export const TEAM_ACCENT_MATERIAL_NAME = 'emad_team_accent';

interface GeometryBuilder {
  positions: number[];
  normals: number[];
  indices: number[];
}

function createGeometryBuilder(): GeometryBuilder {
  return { positions: [], normals: [], indices: [] };
}

function appendBox(
  b: GeometryBuilder,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const hx = Math.max(1e-4, sx * 0.5);
  const hy = Math.max(1e-4, sy * 0.5);
  const hz = Math.max(1e-4, sz * 0.5);
  const faces: Array<{ n: [number, number, number]; v: Array<[number, number, number]> }> = [
    { n: [0, 0, 1], v: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]] },
    { n: [0, 0, -1], v: [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]] },
    { n: [1, 0, 0], v: [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]] },
    { n: [-1, 0, 0], v: [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]] },
    { n: [0, 1, 0], v: [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]] },
    { n: [0, -1, 0], v: [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]] },
  ];
  for (const f of faces) {
    const base = b.positions.length / 3;
    for (const [vx, vy, vz] of f.v) {
      b.positions.push(cx + vx, cy + vy, cz + vz);
      b.normals.push(f.n[0], f.n[1], f.n[2]);
    }
    b.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

function appendClosedEllipticalCollarZ(
  b: GeometryBuilder,
  cx: number,
  cy: number,
  zMid: number,
  rx: number,
  ry: number,
  halfLen: number,
  segs = 16,
): void {
  const rX = Math.max(1e-3, rx);
  const rY = Math.max(1e-3, ry);
  const z0 = zMid - Math.max(1e-3, halfLen);
  const z1 = zMid + Math.max(1e-3, halfLen);

  // Side wall (separate duplicated ring per angle so normals are clean and smooth)
  const sideBase = b.positions.length / 3;
  for (let i = 0; i <= segs; i++) {
    const th = (i / segs) * Math.PI * 2;
    const c = Math.cos(th);
    const s = Math.sin(th);
    // Outward normal on an ellipse (x/rx)^2 + (y/ry)^2 = 1 is proportional to (cos/rx, sin/ry, 0)
    const nxRaw = c / rX;
    const nyRaw = s / rY;
    const nLen = Math.hypot(nxRaw, nyRaw) || 1;
    const nx = nxRaw / nLen;
    const ny = nyRaw / nLen;

    b.positions.push(cx + rX * c, cy + rY * s, z0);
    b.normals.push(nx, ny, 0);

    b.positions.push(cx + rX * c, cy + rY * s, z1);
    b.normals.push(nx, ny, 0);
  }
  for (let i = 0; i < segs; i++) {
    const a = sideBase + i * 2;
    b.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }

  // -Z cap
  const backCenter = b.positions.length / 3;
  b.positions.push(cx, cy, z0);
  b.normals.push(0, 0, -1);
  for (let i = 0; i <= segs; i++) {
    const th = (i / segs) * Math.PI * 2;
    b.positions.push(cx + rX * Math.cos(th), cy + rY * Math.sin(th), z0);
    b.normals.push(0, 0, -1);
  }
  for (let i = 0; i < segs; i++) {
    b.indices.push(backCenter, backCenter + 1 + i + 1, backCenter + 1 + i);
  }

  // +Z cap
  const frontCenter = b.positions.length / 3;
  b.positions.push(cx, cy, z1);
  b.normals.push(0, 0, 1);
  for (let i = 0; i <= segs; i++) {
    const th = (i / segs) * Math.PI * 2;
    b.positions.push(cx + rX * Math.cos(th), cy + rY * Math.sin(th), z1);
    b.normals.push(0, 0, 1);
  }
  for (let i = 0; i < segs; i++) {
    b.indices.push(frontCenter, frontCenter + 1 + i, frontCenter + 1 + i + 1);
  }
}

function collectMeshVertices(doc: Document): {
  pts: Array<[number, number, number]>;
  min: [number, number, number];
  max: [number, number, number];
} {
  const pts: Array<[number, number, number]> = [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const tmp: [number, number, number] = [0, 0, 0];

  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  const activeMeshes: Array<ReturnType<typeof root.listMeshes>[number]> = [];
  const seenMeshes = new Set<object>();
  if (scene) {
    const visit = (node: ReturnType<typeof root.listNodes>[number]) => {
      const m = node.getMesh();
      if (m && !seenMeshes.has(m)) {
        seenMeshes.add(m);
        activeMeshes.push(m);
      }
      for (const ch of node.listChildren()) visit(ch);
    };
    for (const ch of scene.listChildren()) visit(ch);
  }
  const meshes = activeMeshes.length > 0 ? activeMeshes : root.listMeshes();

  for (const mesh of meshes) {
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
      if (prim.getMaterial()?.getName() === TEAM_ACCENT_MATERIAL_NAME) continue;
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const posCount = pos.getCount();
      const idx = prim.getIndices();
      if (idx) {
        const used = new Set<number>();
        const idxCount = idx.getCount();
        for (let i = 0; i < idxCount; i++) {
          const vi = idx.getScalar(i);
          if (vi >= 0 && vi < posCount) used.add(vi);
        }
        for (const vi of used) {
          pos.getElement(vi, tmp);
          const [x, y, z] = tmp;
          pts.push([x, y, z]);
          if (x < min[0]) min[0] = x;
          if (y < min[1]) min[1] = y;
          if (z < min[2]) min[2] = z;
          if (x > max[0]) max[0] = x;
          if (y > max[1]) max[1] = y;
          if (z > max[2]) max[2] = z;
        }
      } else {
        for (let i = 0; i < posCount; i++) {
          pos.getElement(i, tmp);
          const [x, y, z] = tmp;
          pts.push([x, y, z]);
          if (x < min[0]) min[0] = x;
          if (y < min[1]) min[1] = y;
          if (z < min[2]) min[2] = z;
          if (x > max[0]) max[0] = x;
          if (y > max[1]) max[1] = y;
          if (z > max[2]) max[2] = z;
        }
      }
    }
  }
  return { pts, min, max };
}

/**
 * Attaches a compact, untextured `emad_team_accent` glTF primitive to the primary
 * mesh so Three.js workbenches can dynamically tint IFF beacons/strips per team/tier
 * without mutating the baked TRELLIS PBR diffuse texture.
 */
export function attachTeamAccentPrimitive(doc: Document, preset: TeamAccentPreset): boolean {
  if (preset === 'none') return false;

  const { pts, min, max } = collectMeshVertices(doc);
  if (pts.length === 0 || !Number.isFinite(min[0])) return false;

  const root = doc.getRoot();
  const targetMesh =
    root.getDefaultScene()?.listChildren().find((n) => n.getMesh())?.getMesh() ??
    root.listMeshes()[0];
  if (!targetMesh) return false;

  const W = Math.max(1e-3, max[0] - min[0]);
  const H = Math.max(1e-3, max[1] - min[1]);
  const L = Math.max(1e-3, max[2] - min[2]);
  const cxBox = 0.5 * (min[0] + max[0]);
  const cyBox = 0.5 * (min[1] + max[1]);
  const czBox = 0.5 * (min[2] + max[2]);

  const builder = createGeometryBuilder();

  if (preset === 'missile_band') {
    const zLo = min[2] + 0.55 * L;
    const zHi = min[2] + 0.72 * L;
    const slab = pts.filter((p) => p[2] >= zLo && p[2] <= zHi);
    const sample = slab.length >= 6 ? slab : pts;

    let sxMin = Infinity, sxMax = -Infinity, syMin = Infinity, syMax = -Infinity;
    for (const [x, y] of sample) {
      if (x < sxMin) sxMin = x;
      if (x > sxMax) sxMax = x;
      if (y < syMin) syMin = y;
      if (y > syMax) syMax = y;
    }
    const cx = 0.5 * (sxMin + sxMax);
    const cy = 0.5 * (syMin + syMax);
    const dxAbs = sample.map((p) => Math.abs(p[0] - cx)).sort((a, b) => a - b);
    const dyAbs = sample.map((p) => Math.abs(p[1] - cy)).sort((a, b) => a - b);
    const pIdx = Math.min(sample.length - 1, Math.floor(0.85 * (sample.length - 1)));
    const p85x = dxAbs[pIdx] ?? 0.08 * L;
    const p85y = dyAbs[pIdx] ?? 0.08 * L;

    const ry = Math.max(p85y, 0.02 * L);
    const rx = Math.min(Math.max(p85x, 0.02 * L), Math.max(ry * 1.45, 0.08 * L));
    const zMid = min[2] + 0.635 * L;
    appendClosedEllipticalCollarZ(builder, cx, cy, zMid, rx * 1.08, ry * 1.08, 0.045 * L, 16);
  } else if (preset === 'aircraft_nav') {
    const leftPool = pts.filter((p) => p[0] <= min[0] + 0.12 * W);
    const rightPool = pts.filter((p) => p[0] >= max[0] - 0.12 * W);
    const avgYZ = (pool: Array<[number, number, number]>, fallback: [number, number, number]) => {
      if (pool.length === 0) return { y: fallback[1], z: fallback[2] };
      let sy = 0;
      let sz = 0;
      for (const p of pool) {
        sy += p[1];
        sz += p[2];
      }
      return { y: sy / pool.length, z: sz / pool.length };
    };
    const leftAvg = avgYZ(leftPool, [min[0], cyBox, czBox]);
    const rightAvg = avgYZ(rightPool, [max[0], cyBox, czBox]);
    const alignedZ = Math.abs(leftAvg.z - rightAvg.z) <= 0.25 * L ? 0.5 * (leftAvg.z + rightAvg.z) : null;

    const podSx = Math.max(0.06, 0.032 * W);
    const podSy = Math.max(0.06, 0.04 * H);
    const podSz = Math.max(0.18, 0.085 * L);
    // Inset wingtip pods slightly so W/L overall envelope stays tightly bounded
    appendBox(builder, min[0] + podSx * 0.25, leftAvg.y, alignedZ ?? leftAvg.z, podSx, podSy, podSz);
    appendBox(builder, max[0] - podSx * 0.25, rightAvg.y, alignedZ ?? rightAvg.z, podSx, podSy, podSz);

    const dorsalCandidates = pts.filter(
      (p) => Math.abs(p[0] - cxBox) <= 0.16 * W && p[2] >= min[2] + 0.25 * L && p[2] <= min[2] + 0.75 * L,
    );
    const dPool = dorsalCandidates.length > 0 ? dorsalCandidates : pts;
    let dorsalY = -Infinity;
    let dSumZ = 0;
    let dCount = 0;
    for (const p of dPool) {
      if (p[1] > dorsalY) dorsalY = p[1];
    }
    for (const p of dPool) {
      if (p[1] >= dorsalY - 0.18 * H) {
        dSumZ += p[2];
        dCount++;
      }
    }
    const dorsalZ = dCount > 0 ? dSumZ / dCount : czBox;
    const barSy = Math.max(0.05, 0.05 * H);
    const barSx = Math.max(0.08, 0.035 * W);
    const barSz = Math.max(0.35, 0.14 * L);
    appendBox(builder, cxBox, dorsalY - barSy * 0.15, dorsalZ, barSx, barSy, barSz);
  } else if (preset === 'ground_beacon') {
    const topThreshold = max[1] - 0.15 * H;
    const crown = pts.filter((p) => p[1] >= topThreshold);
    const cPool = crown.length > 0 ? crown : pts;
    let topSumX = 0;
    let topSumZ = 0;
    let topMaxY = -Infinity;
    for (const [x, y, z] of cPool) {
      topSumX += x;
      topSumZ += z;
      if (y > topMaxY) topMaxY = y;
    }
    const topCx = topSumX / cPool.length;
    const topCz = topSumZ / cPool.length;
    const beaconSx = Math.max(0.28, 0.14 * W);
    const beaconSy = Math.max(0.14, 0.045 * H);
    const beaconSz = Math.max(0.28, 0.14 * L);
    // Protrude gently above the highest roof/mast point while anchoring into it
    appendBox(builder, topCx, topMaxY - beaconSy * 0.25, topCz, beaconSx, beaconSy, beaconSz);

    const padSx = Math.max(0.18, 0.08 * W);
    const padSy = Math.max(0.12, 0.035 * H);
    const padSz = Math.max(0.18, 0.08 * L);
    const padY = min[1] + Math.max(padSy * 0.55, 0.04 * H);
    const offX = 0.38 * W;
    const offZ = 0.38 * L;
    for (const sxSign of [-1, 1]) {
      for (const szSign of [-1, 1]) {
        appendBox(builder, cxBox + sxSign * offX, padY, czBox + szSign * offZ, padSx, padSy, padSz);
      }
    }
  } else if (preset === 'naval_nav') {
    const topThreshold = max[1] - 0.15 * H;
    const bridge = pts.filter((p) => p[1] >= topThreshold);
    const bPool = bridge.length > 0 ? bridge : pts;
    let bSumX = 0;
    let bSumZ = 0;
    let bMaxY = -Infinity;
    for (const [x, y, z] of bPool) {
      bSumX += x;
      bSumZ += z;
      if (y > bMaxY) bMaxY = y;
    }
    const topCx = bSumX / bPool.length;
    const topCz = bSumZ / bPool.length;
    const wingSy = Math.max(0.6, 0.03 * H);
    const wingSz = Math.max(0.8, 0.03 * L);
    appendBox(builder, topCx, bMaxY - wingSy * 0.25, topCz, 0.55 * W, wingSy, wingSz);

    const bowSy = Math.max(0.8, 0.06 * H);
    const bowSz = Math.max(1.5, 0.05 * L);
    appendBox(builder, cxBox, min[1] + 0.32 * H, max[2] - 0.06 * L, Math.max(1.2, 0.12 * W), bowSy, bowSz);
  }

  if (builder.indices.length === 0) return false;

  const buffer = root.listBuffers()[0] ?? doc.createBuffer();
  const mat =
    root.listMaterials().find((m) => m.getName() === TEAM_ACCENT_MATERIAL_NAME) ??
    doc
      .createMaterial(TEAM_ACCENT_MATERIAL_NAME)
      .setBaseColorFactor([0.92, 0.96, 1.0, 1.0])
      .setEmissiveFactor([0.22, 0.28, 0.34])
      .setMetallicFactor(0.15)
      .setRoughnessFactor(0.3);

  const vertCount = builder.positions.length / 3;
  const idxArr = vertCount > 65535 ? new Uint32Array(builder.indices) : new Uint16Array(builder.indices);

  const accentPrim = doc
    .createPrimitive()
    .setMode(Primitive.Mode.TRIANGLES)
    .setMaterial(mat)
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(new Float32Array(builder.positions)).setBuffer(buffer))
    .setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(new Float32Array(builder.normals)).setBuffer(buffer))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(idxArr).setBuffer(buffer));

  targetMesh.addPrimitive(accentPrim);
  return true;
}
