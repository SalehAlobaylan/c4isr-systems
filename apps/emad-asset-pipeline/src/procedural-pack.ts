import { Document, NodeIO, Primitive } from '@gltf-transform/core';
import sharp from 'sharp';
import type { AssetProfileId, PivotMode } from './profiles.js';
import type { TeamAccentPreset } from './team-accent.js';

interface GeometryPart {
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

function createPart(): GeometryPart {
  return { positions: [], normals: [], uvs: [], indices: [] };
}

function pushBox(
  part: GeometryPart,
  cx: number,
  cy: number,
  cz: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const hx = sx / 2, hy = sy / 2, hz = sz / 2;
  const faces: Array<{ n: [number, number, number]; v: Array<[number, number, number, number, number]> }> = [
    { n: [0, 0, 1], v: [[-hx, -hy, hz, 0, 1], [hx, -hy, hz, 1, 1], [hx, hy, hz, 1, 0], [-hx, hy, hz, 0, 0]] },
    { n: [0, 0, -1], v: [[hx, -hy, -hz, 0, 1], [-hx, -hy, -hz, 1, 1], [-hx, hy, -hz, 1, 0], [hx, hy, -hz, 0, 0]] },
    { n: [1, 0, 0], v: [[hx, -hy, hz, 0, 1], [hx, -hy, -hz, 1, 1], [hx, hy, -hz, 1, 0], [hx, hy, hz, 0, 0]] },
    { n: [-1, 0, 0], v: [[-hx, -hy, -hz, 0, 1], [-hx, -hy, hz, 1, 1], [-hx, hy, hz, 1, 0], [-hx, hy, -hz, 0, 0]] },
    { n: [0, 1, 0], v: [[-hx, hy, hz, 0, 1], [hx, hy, hz, 1, 1], [hx, hy, -hz, 1, 0], [-hx, hy, -hz, 0, 0]] },
    { n: [0, -1, 0], v: [[-hx, -hy, -hz, 0, 1], [hx, -hy, -hz, 1, 1], [hx, -hy, hz, 1, 0], [-hx, -hy, hz, 0, 0]] },
  ];
  for (const f of faces) {
    const base = part.positions.length / 3;
    for (const [vx, vy, vz, u, v] of f.v) {
      part.positions.push(cx + vx, cy + vy, cz + vz);
      part.normals.push(f.n[0], f.n[1], f.n[2]);
      part.uvs.push(u, v);
    }
    part.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
}

function pushCylinderZ(
  part: GeometryPart,
  cx: number,
  cy: number,
  z0: number,
  z1: number,
  r0: number,
  r1: number,
  segs = 14,
): void {
  const dz = z1 - z0;
  const dr = r0 - r1;
  const slopeLen = Math.hypot(dz, dr) || 1;
  const nZ = dr / slopeLen;
  const nR = dz / slopeLen;

  // Side ring
  const sideBase = part.positions.length / 3;
  for (let i = 0; i <= segs; i++) {
    const th = (i / segs) * Math.PI * 2;
    const c = Math.cos(th), s = Math.sin(th);
    part.positions.push(cx + r0 * c, cy + r0 * s, z0);
    part.normals.push(c * nR, s * nR, nZ);
    part.uvs.push(i / segs, 1);

    part.positions.push(cx + r1 * c, cy + r1 * s, z1);
    part.normals.push(c * nR, s * nR, nZ);
    part.uvs.push(i / segs, 0);
  }
  for (let i = 0; i < segs; i++) {
    const a = sideBase + i * 2;
    part.indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }

  // Caps
  if (r0 > 1e-4) {
    const capCenter = part.positions.length / 3;
    part.positions.push(cx, cy, z0);
    part.normals.push(0, 0, -1);
    part.uvs.push(0.5, 0.5);
    for (let i = 0; i <= segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      part.positions.push(cx + r0 * Math.cos(th), cy + r0 * Math.sin(th), z0);
      part.normals.push(0, 0, -1);
      part.uvs.push(0.5 + 0.5 * Math.cos(th), 0.5 + 0.5 * Math.sin(th));
    }
    for (let i = 0; i < segs; i++) {
      part.indices.push(capCenter, capCenter + 1 + i + 1, capCenter + 1 + i);
    }
  }
  if (r1 > 1e-4) {
    const capCenter = part.positions.length / 3;
    part.positions.push(cx, cy, z1);
    part.normals.push(0, 0, 1);
    part.uvs.push(0.5, 0.5);
    for (let i = 0; i <= segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      part.positions.push(cx + r1 * Math.cos(th), cy + r1 * Math.sin(th), z1);
      part.normals.push(0, 0, 1);
      part.uvs.push(0.5 + 0.5 * Math.cos(th), 0.5 + 0.5 * Math.sin(th));
    }
    for (let i = 0; i < segs; i++) {
      part.indices.push(capCenter, capCenter + 1 + i, capCenter + 1 + i + 1);
    }
  }
}

function pushCylinderY(
  part: GeometryPart,
  cx: number,
  y0: number,
  y1: number,
  cz: number,
  r0: number,
  r1: number,
  segs = 14,
): void {
  const dy = y1 - y0;
  const dr = r0 - r1;
  const slopeLen = Math.hypot(dy, dr) || 1;
  const nY = dr / slopeLen;
  const nR = dy / slopeLen;

  const sideBase = part.positions.length / 3;
  for (let i = 0; i <= segs; i++) {
    const th = (i / segs) * Math.PI * 2;
    const c = Math.cos(th), s = Math.sin(th);
    part.positions.push(cx + r0 * c, y0, cz + r0 * s);
    part.normals.push(c * nR, nY, s * nR);
    part.uvs.push(i / segs, 1);

    part.positions.push(cx + r1 * c, y1, cz + r1 * s);
    part.normals.push(c * nR, nY, s * nR);
    part.uvs.push(i / segs, 0);
  }
  for (let i = 0; i < segs; i++) {
    const a = sideBase + i * 2;
    part.indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }

  if (r0 > 1e-4) {
    const cIdx = part.positions.length / 3;
    part.positions.push(cx, y0, cz);
    part.normals.push(0, -1, 0);
    part.uvs.push(0.5, 0.5);
    for (let i = 0; i <= segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      part.positions.push(cx + r0 * Math.cos(th), y0, cz + r0 * Math.sin(th));
      part.normals.push(0, -1, 0);
      part.uvs.push(0.5, 0.5);
    }
    for (let i = 0; i < segs; i++) {
      part.indices.push(cIdx, cIdx + 1 + i, cIdx + 1 + i + 1);
    }
  }
  if (r1 > 1e-4) {
    const cIdx = part.positions.length / 3;
    part.positions.push(cx, y1, cz);
    part.normals.push(0, 1, 0);
    part.uvs.push(0.5, 0.5);
    for (let i = 0; i <= segs; i++) {
      const th = (i / segs) * Math.PI * 2;
      part.positions.push(cx + r1 * Math.cos(th), y1, cz + r1 * Math.sin(th));
      part.normals.push(0, 1, 0);
      part.uvs.push(0.5, 0.5);
    }
    for (let i = 0; i < segs; i++) {
      part.indices.push(cIdx, cIdx + 1 + i + 1, cIdx + 1 + i);
    }
  }
}

function pushPrismTriangleY(
  part: GeometryPart,
  ptsXZ: Array<[number, number]>,
  y0: number,
  y1: number,
): void {
  // Simple convex polygon extrusion along Y (3+ points CCW in XZ)
  const n = ptsXZ.length;
  // Top face
  const topBase = part.positions.length / 3;
  for (const [x, z] of ptsXZ) {
    part.positions.push(x, y1, z);
    part.normals.push(0, 1, 0);
    part.uvs.push(0.5, 0.5);
  }
  for (let i = 1; i + 1 < n; i++) {
    part.indices.push(topBase, topBase + i + 1, topBase + i);
  }
  // Bottom face
  const botBase = part.positions.length / 3;
  for (const [x, z] of ptsXZ) {
    part.positions.push(x, y0, z);
    part.normals.push(0, -1, 0);
    part.uvs.push(0.5, 0.5);
  }
  for (let i = 1; i + 1 < n; i++) {
    part.indices.push(botBase, botBase + i, botBase + i + 1);
  }
  // Sides
  for (let i = 0; i < n; i++) {
    const [x0, z0] = ptsXZ[i];
    const [x1, z1] = ptsXZ[(i + 1) % n];
    const dx = x1 - x0, dz = z1 - z0;
    const len = Math.hypot(dx, dz) || 1;
    const nx = dz / len, nz = -dx / len;
    const b = part.positions.length / 3;
    part.positions.push(x0, y0, z0, x1, y0, z1, x1, y1, z1, x0, y1, z0);
    part.normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz);
    part.uvs.push(0, 1, 1, 1, 1, 0, 0, 0);
    part.indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
}

interface MaterialSpec {
  name: string;
  baseColor: [number, number, number, number];
  emissive?: [number, number, number];
  metallic?: number;
  roughness?: number;
  texturePng?: Buffer;
}

async function buildGlbFromParts(
  meshName: string,
  entries: Array<{ part: GeometryPart; material: MaterialSpec }>,
): Promise<Buffer> {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const scene = doc.createScene('Scene');
  doc.getRoot().setDefaultScene(scene);
  const mesh = doc.createMesh(meshName);

  for (const { part, material } of entries) {
    if (part.indices.length === 0) continue;
    const mat = doc
      .createMaterial(material.name)
      .setBaseColorFactor(material.baseColor)
      .setMetallicFactor(material.metallic ?? 0.25)
      .setRoughnessFactor(material.roughness ?? 0.55);
    if (material.emissive) mat.setEmissiveFactor(material.emissive);
    if (material.texturePng) {
      const tex = doc
        .createTexture(`${material.name}-tex`)
        .setImage(new Uint8Array(material.texturePng))
        .setMimeType('image/png')
        .setURI('');
      mat.setBaseColorTexture(tex);
    }

    const posAcc = doc.createAccessor().setType('VEC3').setArray(new Float32Array(part.positions)).setBuffer(buffer);
    const normAcc = doc.createAccessor().setType('VEC3').setArray(new Float32Array(part.normals)).setBuffer(buffer);
    const uvAcc = doc.createAccessor().setType('VEC2').setArray(new Float32Array(part.uvs)).setBuffer(buffer);
    const idxArr =
      part.positions.length / 3 > 65535
        ? new Uint32Array(part.indices)
        : new Uint16Array(part.indices);
    const idxAcc = doc.createAccessor().setType('SCALAR').setArray(idxArr).setBuffer(buffer);

    const prim = doc
      .createPrimitive()
      .setMode(Primitive.Mode.TRIANGLES)
      .setMaterial(mat)
      .setAttribute('POSITION', posAcc)
      .setAttribute('NORMAL', normAcc)
      .setAttribute('TEXCOORD_0', uvAcc)
      .setIndices(idxAcc);
    mesh.addPrimitive(prim);
  }

  const node = doc.createNode(meshName).setMesh(mesh);
  scene.addChild(node);
  const io = new NodeIO();
  const u8 = await io.writeBinary(doc);
  return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
}

async function renderMunicipalBarrierTexture(variant: 'clean' | 'dusty'): Promise<Buffer> {
  const bg = variant === 'clean' ? '#e2e8f0' : '#c6b79c';
  const stripe = variant === 'clean' ? '#dc2626' : '#a84732';
  const bandBg = variant === 'clean' ? '#0f172a' : '#2e2a23';
  const dustOverlay =
    variant === 'dusty'
      ? `<rect x="0" y="0" width="512" height="256" fill="#bfa57a" fill-opacity="0.28"/>`
      : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="256" viewBox="0 0 512 256">
    <rect width="512" height="256" fill="${bg}"/>
    <g fill="${stripe}">
      <polygon points="0,0 64,0 24,84 -40,84"/>
      <polygon points="128,0 192,0 152,84 88,84"/>
      <polygon points="256,0 320,0 280,84 216,84"/>
      <polygon points="384,0 448,0 408,84 344,84"/>
      <polygon points="512,0 576,0 536,84 472,84"/>
    </g>
    <rect x="0" y="92" width="512" height="72" fill="${bandBg}"/>
    <text x="256" y="138" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" font-weight="700" fill="#f8fafc" text-anchor="middle">EMAD · ROAD CLOSED</text>
    <rect x="0" y="176" width="512" height="80" fill="${bg}"/>
    <rect x="16" y="192" width="480" height="44" rx="6" fill="#cbd5e1" stroke="#64748b" stroke-width="3"/>
    ${dustOverlay}
  </svg>`;
  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
}

export interface ProceduralAssetSpec {
  role: string;
  displayName: string;
  profile: AssetProfileId;
  pivot: PivotMode;
  tacticalScaleDefault: number;
  tintTargets: string[];
  teamAccent: TeamAccentPreset;
  /** Optional local EMAD static geometry source path relative to repo root */
  localSourceRelPath?: string;
  referenceHeightM?: number;
  referenceLengthM?: number;
  buildRawGlb: () => Promise<Buffer>;
}

export const PROCEDURAL_SIM_ASSETS: ProceduralAssetSpec[] = [
  {
    role: 'ballistic_missile',
    displayName: 'Tactical Ballistic Missile (SRBM)',
    profile: 'sim-tactical-lod1',
    pivot: 'center',
    tacticalScaleDefault: 12.0,
    tintTargets: ['accent'],
    teamAccent: 'missile_band',
    referenceLengthM: 9.9,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      const plume = createPart();
      // ~9.2 m length along +Z, 0.9 m diameter
      pushCylinderZ(hull, 0, 0, -4.4, 2.6, 0.48, 0.44, 14);
      pushCylinderZ(accent, 0, 0, 2.6, 4.8, 0.44, 0.02, 14);
      // 4 cruciform tail fins
      pushBox(accent, 0, 0, -3.5, 2.2, 0.1, 1.3);
      pushBox(accent, 0, 0, -3.5, 0.1, 2.2, 1.3);
      // Nozzle & glow
      pushCylinderZ(plume, 0, 0, -5.1, -4.4, 0.25, 0.4, 10);
      return buildGlbFromParts('ballistic_missile', [
        { part: hull, material: { name: 'hull', baseColor: [0.78, 0.82, 0.86, 1], metallic: 0.45, roughness: 0.35 } },
        { part: accent, material: { name: 'accent', baseColor: [0.96, 0.34, 0.44, 1], emissive: [0.35, 0.05, 0.1], metallic: 0.3, roughness: 0.4 } },
        { part: plume, material: { name: 'plume', baseColor: [1.0, 0.84, 0.45, 1], emissive: [0.95, 0.55, 0.1], metallic: 0.0, roughness: 0.2 } },
      ]);
    },
  },
  {
    role: 'cruise_missile',
    displayName: 'Low-Altitude Cruise Missile',
    profile: 'sim-tactical-lod1',
    pivot: 'center',
    tacticalScaleDefault: 14.0,
    tintTargets: ['accent'],
    teamAccent: 'missile_band',
    referenceLengthM: 6.2,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      // ~6.2 m length, 3.0 m swept wing
      pushCylinderZ(hull, 0, 0, -3.0, 2.1, 0.28, 0.26, 12);
      pushCylinderZ(accent, 0, 0, 2.1, 3.2, 0.26, 0.03, 12);
      pushBox(accent, 0, 0.02, 0.2, 3.0, 0.08, 0.72);
      pushBox(hull, 0, 0.0, -2.4, 1.3, 0.07, 0.45);
      pushBox(accent, 0, 0.42, -2.4, 0.07, 0.82, 0.48);
      pushCylinderZ(hull, 0, -0.34, -1.9, -0.8, 0.14, 0.16, 10);
      return buildGlbFromParts('cruise_missile', [
        { part: hull, material: { name: 'hull', baseColor: [0.68, 0.74, 0.78, 1], metallic: 0.4, roughness: 0.4 } },
        { part: accent, material: { name: 'accent', baseColor: [0.98, 0.57, 0.24, 1], emissive: [0.35, 0.14, 0.03], metallic: 0.25, roughness: 0.4 } },
      ]);
    },
  },
  {
    role: 'one_way_uav',
    displayName: 'Delta-Wing One-Way UAV',
    profile: 'sim-tactical-lod1',
    pivot: 'center',
    tacticalScaleDefault: 18.0,
    tintTargets: ['accent'],
    teamAccent: 'aircraft_nav',
    localSourceRelPath: 'private/local/data/uav.glb',
    referenceLengthM: 3.5,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      // ~3.5 m length, 2.5 m delta wingspan
      pushCylinderZ(hull, 0, 0, -1.5, 1.7, 0.22, 0.05, 10);
      pushPrismTriangleY(
        accent,
        [
          [0, 1.55],
          [1.28, -1.35],
          [0, -1.05],
          [-1.28, -1.35],
        ],
        -0.04,
        0.05,
      );
      pushBox(accent, 1.25, 0.22, -1.1, 0.06, 0.52, 0.56);
      pushBox(accent, -1.25, 0.22, -1.1, 0.06, 0.52, 0.56);
      return buildGlbFromParts('one_way_uav', [
        { part: hull, material: { name: 'hull', baseColor: [0.76, 0.78, 0.82, 1], metallic: 0.25, roughness: 0.5 } },
        { part: accent, material: { name: 'accent', baseColor: [0.95, 0.42, 0.68, 1], emissive: [0.35, 0.06, 0.2], metallic: 0.2, roughness: 0.45 } },
      ]);
    },
  },
  {
    role: 'decoy',
    displayName: 'Miniature RF Air-Launched Decoy',
    profile: 'sim-tactical-lod1',
    pivot: 'center',
    tacticalScaleDefault: 20.0,
    tintTargets: ['accent'],
    teamAccent: 'aircraft_nav',
    referenceLengthM: 2.45,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      pushCylinderZ(hull, 0, 0, -1.1, 0.9, 0.14, 0.12, 10);
      pushCylinderZ(accent, 0, 0, 0.9, 1.35, 0.12, 0.02, 10);
      pushBox(accent, 0, 0, 0.05, 1.75, 0.05, 0.34);
      pushBox(hull, 0, 0.22, -0.95, 0.05, 0.45, 0.28);
      return buildGlbFromParts('decoy', [
        { part: hull, material: { name: 'hull', baseColor: [0.85, 0.85, 0.78, 1], metallic: 0.3, roughness: 0.45 } },
        { part: accent, material: { name: 'accent', baseColor: [0.99, 0.88, 0.28, 1], emissive: [0.4, 0.32, 0.04], metallic: 0.2, roughness: 0.35 } },
      ]);
    },
  },
  {
    role: 'interceptor',
    displayName: 'Guided Air-Defense Interceptor',
    profile: 'sim-tactical-lod1',
    pivot: 'center',
    tacticalScaleDefault: 12.0,
    tintTargets: ['accent'],
    teamAccent: 'missile_band',
    referenceLengthM: 6.3,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      const plume = createPart();
      pushCylinderZ(hull, 0, 0, -2.5, 1.9, 0.21, 0.19, 12);
      pushCylinderZ(accent, 0, 0, 1.9, 2.9, 0.19, 0.02, 12);
      pushBox(accent, 0, 0, -1.9, 1.15, 0.06, 0.68);
      pushBox(accent, 0, 0, -1.9, 0.06, 1.15, 0.68);
      pushCylinderZ(plume, 0, 0, -3.4, -2.5, 0.1, 0.2, 8);
      return buildGlbFromParts('interceptor', [
        { part: hull, material: { name: 'hull', baseColor: [0.92, 0.98, 0.95, 1], metallic: 0.35, roughness: 0.28 } },
        { part: accent, material: { name: 'accent', baseColor: [0.35, 0.92, 0.66, 1], emissive: [0.1, 0.45, 0.25], metallic: 0.25, roughness: 0.35 } },
        { part: plume, material: { name: 'plume', baseColor: [0.7, 1.0, 0.88, 1], emissive: [0.4, 0.95, 0.72], metallic: 0.0, roughness: 0.2 } },
      ]);
    },
  },
  {
    role: 'tier1_sam',
    displayName: 'Tier-1 Long-Range SAM Launcher',
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    tacticalScaleDefault: 5.5,
    tintTargets: ['accent'],
    teamAccent: 'ground_beacon',
    referenceHeightM: 4.25,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      // Heavy 8x8 TEL chassis (~9.5 m x 3.2 m x 3.4 m) + angled quad canisters
      pushBox(hull, 0, 0.85, 0, 3.0, 1.1, 9.2);
      pushBox(hull, 0, 1.85, 2.9, 2.7, 1.3, 2.8);
      for (const wz of [-3.2, -1.2, 1.1, 3.2]) {
        pushCylinderZ(hull, -1.45, 0.55, wz - 0.4, wz + 0.4, 0.55, 0.55, 10);
        pushCylinderZ(hull, 1.45, 0.55, wz - 0.4, wz + 0.4, 0.55, 0.55, 10);
      }
      // Quad canister pack raised at rear
      pushBox(accent, -0.75, 2.55, -1.6, 1.05, 1.1, 5.2);
      pushBox(accent, 0.75, 2.55, -1.6, 1.05, 1.1, 5.2);
      pushBox(accent, -0.75, 3.7, -1.6, 1.05, 1.1, 5.2);
      pushBox(accent, 0.75, 3.7, -1.6, 1.05, 1.1, 5.2);
      return buildGlbFromParts('tier1_sam', [
        { part: hull, material: { name: 'hull', baseColor: [0.28, 0.34, 0.38, 1], metallic: 0.35, roughness: 0.65 } },
        { part: accent, material: { name: 'accent', baseColor: [0.22, 0.74, 0.97, 1], emissive: [0.05, 0.25, 0.4], metallic: 0.3, roughness: 0.4 } },
      ]);
    },
  },
  {
    role: 'tier2_shorad',
    displayName: 'Tier-2 Mobile SHORAD Battery',
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    tacticalScaleDefault: 6.0,
    tintTargets: ['accent'],
    teamAccent: 'ground_beacon',
    referenceHeightM: 3.6,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      pushBox(hull, 0, 0.85, 0, 2.8, 1.2, 6.8);
      pushBox(hull, 0, 1.85, 0.3, 2.1, 0.95, 2.4);
      pushCylinderY(accent, 0, 2.35, 3.35, -0.2, 0.35, 0.25, 10);
      pushBox(accent, 0, 3.55, -0.2, 2.1, 0.65, 0.3);
      pushBox(accent, -1.35, 2.25, 0.2, 0.55, 0.75, 2.4);
      pushBox(accent, 1.35, 2.25, 0.2, 0.55, 0.75, 2.4);
      return buildGlbFromParts('tier2_shorad', [
        { part: hull, material: { name: 'hull', baseColor: [0.26, 0.36, 0.32, 1], metallic: 0.35, roughness: 0.65 } },
        { part: accent, material: { name: 'accent', baseColor: [0.2, 0.83, 0.6, 1], emissive: [0.05, 0.3, 0.18], metallic: 0.3, roughness: 0.4 } },
      ]);
    },
  },
  {
    role: 'tier3_point_defense',
    displayName: 'Tier-3 Point Defense Turret',
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    tacticalScaleDefault: 7.0,
    tintTargets: ['accent'],
    teamAccent: 'ground_beacon',
    referenceHeightM: 3.55,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      pushCylinderY(hull, 0, 0, 1.3, 0, 1.8, 1.5, 12);
      pushCylinderY(accent, 0, 1.3, 2.8, 0, 1.1, 0.95, 12);
      pushCylinderZ(accent, 0, 2.2, 0.5, 3.4, 0.16, 0.12, 10);
      pushCylinderY(hull, 0, 2.8, 3.55, -0.2, 0.62, 0.42, 10);
      return buildGlbFromParts('tier3_point_defense', [
        { part: hull, material: { name: 'hull', baseColor: [0.32, 0.35, 0.38, 1], metallic: 0.45, roughness: 0.55 } },
        { part: accent, material: { name: 'accent', baseColor: [0.98, 0.75, 0.14, 1], emissive: [0.35, 0.22, 0.02], metallic: 0.3, roughness: 0.35 } },
      ]);
    },
  },
  {
    role: 'radar',
    displayName: '3D Surveillance Phased-Array Radar',
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    tacticalScaleDefault: 5.5,
    tintTargets: ['accent'],
    teamAccent: 'ground_beacon',
    localSourceRelPath: 'private/local/data/sensor.glb',
    referenceHeightM: 7.5,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      pushBox(hull, 0, 0.9, 0, 3.2, 1.8, 5.2);
      pushCylinderY(hull, 0, 1.8, 4.4, -0.4, 0.55, 0.45, 10);
      pushBox(accent, 0, 5.6, -0.4, 4.4, 2.2, 0.45);
      pushBox(hull, 0, 6.9, -0.4, 4.6, 0.28, 0.28);
      return buildGlbFromParts('radar', [
        { part: hull, material: { name: 'hull', baseColor: [0.24, 0.32, 0.4, 1], metallic: 0.4, roughness: 0.6 } },
        { part: accent, material: { name: 'accent', baseColor: [0.22, 0.74, 0.97, 1], emissive: [0.06, 0.28, 0.42], metallic: 0.3, roughness: 0.35 } },
      ]);
    },
  },
  {
    role: 'eo_ir',
    displayName: 'EO/IR Optical Gimbal Mast',
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    tacticalScaleDefault: 6.5,
    tintTargets: ['accent'],
    teamAccent: 'ground_beacon',
    referenceHeightM: 5.6,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      pushCylinderY(hull, 0, 0, 0.8, 0, 1.3, 1.0, 10);
      pushCylinderY(hull, 0, 0.8, 4.6, 0, 0.26, 0.22, 10);
      pushBox(accent, 0, 5.1, 0, 1.1, 1.0, 1.0);
      pushCylinderZ(hull, 0, 5.1, 0.4, 0.85, 0.34, 0.28, 10);
      return buildGlbFromParts('eo_ir', [
        { part: hull, material: { name: 'hull', baseColor: [0.3, 0.34, 0.38, 1], metallic: 0.4, roughness: 0.55 } },
        { part: accent, material: { name: 'accent', baseColor: [0.98, 0.75, 0.14, 1], emissive: [0.32, 0.2, 0.02], metallic: 0.25, roughness: 0.35 } },
      ]);
    },
  },
  {
    role: 'acoustic',
    displayName: 'Acoustic Direction-Finding Array',
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    tacticalScaleDefault: 7.0,
    tintTargets: ['accent'],
    teamAccent: 'ground_beacon',
    referenceHeightM: 4.2,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      pushCylinderY(hull, 0, 0, 0.7, 0, 1.1, 0.8, 8);
      pushCylinderY(hull, 0, 0.7, 3.6, 0, 0.2, 0.16, 8);
      pushBox(accent, 0, 3.8, 0, 2.8, 0.16, 0.16);
      pushBox(accent, 0, 3.8, 0, 0.16, 0.16, 2.8);
      for (const [x, z] of [[1.4, 0], [-1.4, 0], [0, 1.4], [0, -1.4]]) {
        pushCylinderY(accent, x, 3.8, 4.2, z, 0.22, 0.18, 8);
      }
      return buildGlbFromParts('acoustic', [
        { part: hull, material: { name: 'hull', baseColor: [0.32, 0.32, 0.4, 1], metallic: 0.4, roughness: 0.55 } },
        { part: accent, material: { name: 'accent', baseColor: [0.75, 0.52, 0.99, 1], emissive: [0.22, 0.1, 0.38], metallic: 0.25, roughness: 0.4 } },
      ]);
    },
  },
  {
    role: 'civilian_airliner',
    displayName: 'Commercial Civilian Airliner',
    profile: 'sim-tactical-lod1',
    pivot: 'center',
    tacticalScaleDefault: 3.2,
    tintTargets: ['accent'],
    teamAccent: 'aircraft_nav',
    localSourceRelPath: 'private/local/data/fixed-wing.glb',
    referenceLengthM: 37.5,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      // ~37 m narrow-body airliner
      pushCylinderZ(hull, 0, 0, -17.0, 14.0, 1.9, 1.9, 14);
      pushCylinderZ(hull, 0, 0, 14.0, 18.8, 1.9, 0.25, 14);
      pushCylinderZ(hull, 0, 0.4, -19.0, -17.0, 0.45, 1.9, 12);
      pushBox(accent, 0, -0.2, 1.0, 35.8, 0.55, 4.4);
      pushBox(hull, 0, 0.4, -15.8, 12.6, 0.35, 2.6);
      pushBox(accent, 0, 4.5, -15.5, 0.45, 7.6, 4.2);
      pushCylinderZ(hull, -6.2, -1.2, 1.0, 4.2, 0.9, 0.95, 10);
      pushCylinderZ(hull, 6.2, -1.2, 1.0, 4.2, 0.9, 0.95, 10);
      return buildGlbFromParts('civilian_airliner', [
        { part: hull, material: { name: 'hull', baseColor: [0.94, 0.97, 1.0, 1], metallic: 0.2, roughness: 0.3 } },
        { part: accent, material: { name: 'accent', baseColor: [0.22, 0.74, 0.97, 1], emissive: [0.05, 0.25, 0.42], metallic: 0.25, roughness: 0.35 } },
      ]);
    },
  },
  {
    role: 'commercial_vessel',
    displayName: 'Commercial Coastal Cargo Vessel',
    profile: 'sim-tactical-lod1',
    pivot: 'ground',
    tacticalScaleDefault: 2.0,
    tintTargets: ['accent'],
    teamAccent: 'naval_nav',
    localSourceRelPath: 'private/local/data/vessel.glb',
    referenceLengthM: 85.0,
    buildRawGlb: async () => {
      const hull = createPart();
      const accent = createPart();
      pushBox(hull, 0, 3.5, 0, 16.0, 7.0, 74.0);
      pushPrismTriangleY(hull, [[-8, 37], [8, 37], [0, 48]], 0, 7.0);
      pushBox(accent, 0, 11.0, -24.0, 13.0, 8.0, 14.0);
      pushBox(accent, 0, 9.0, 8.0, 12.5, 4.5, 36.0);
      return buildGlbFromParts('commercial_vessel', [
        { part: hull, material: { name: 'hull', baseColor: [0.22, 0.34, 0.38, 1], metallic: 0.3, roughness: 0.65 } },
        { part: accent, material: { name: 'accent', baseColor: [0.36, 0.91, 0.83, 1], emissive: [0.04, 0.25, 0.22], metallic: 0.2, roughness: 0.45 } },
      ]);
    },
  },
  {
    role: 'municipal_barrier_clean',
    displayName: 'Municipal Road Barrier (Clean)',
    profile: 'sim-prop-lod0',
    pivot: 'ground',
    tacticalScaleDefault: 3.5,
    tintTargets: [],
    teamAccent: 'none',
    referenceHeightM: 1.05,
    buildRawGlb: async () => {
      const body = createPart();
      const base = createPart();
      // Jersey-style municipal barrier: 2.0 m wide (X), 1.05 m high (Y), 0.62 m deep (Z)
      pushBox(base, 0, 0.16, 0, 2.0, 0.32, 0.62);
      pushBox(body, 0, 0.68, 0, 1.96, 0.72, 0.34);
      const texPng = await renderMunicipalBarrierTexture('clean');
      return buildGlbFromParts('municipal_barrier_clean', [
        { part: base, material: { name: 'concrete_base', baseColor: [0.76, 0.78, 0.8, 1], metallic: 0.05, roughness: 0.88 } },
        { part: body, material: { name: 'barrier_panel', baseColor: [1, 1, 1, 1], metallic: 0.05, roughness: 0.6, texturePng: texPng } },
      ]);
    },
  },
  {
    role: 'municipal_barrier_dusty',
    displayName: 'Municipal Road Barrier (Dusty)',
    profile: 'sim-prop-lod0',
    pivot: 'ground',
    tacticalScaleDefault: 3.5,
    tintTargets: [],
    teamAccent: 'none',
    referenceHeightM: 1.05,
    buildRawGlb: async () => {
      const body = createPart();
      const base = createPart();
      pushBox(base, 0, 0.16, 0, 2.0, 0.32, 0.62);
      pushBox(body, 0, 0.68, 0, 1.96, 0.72, 0.34);
      const texPng = await renderMunicipalBarrierTexture('dusty');
      return buildGlbFromParts('municipal_barrier_dusty', [
        { part: base, material: { name: 'concrete_base', baseColor: [0.72, 0.65, 0.54, 1], metallic: 0.05, roughness: 0.94 } },
        { part: body, material: { name: 'barrier_panel', baseColor: [1, 1, 1, 1], metallic: 0.05, roughness: 0.82, texturePng: texPng } },
      ]);
    },
  },
  {
    role: 'traffic_cone',
    displayName: 'Reflective Municipal Traffic Cone',
    profile: 'sim-prop-lod0',
    pivot: 'ground',
    tacticalScaleDefault: 5.0,
    tintTargets: [],
    teamAccent: 'none',
    referenceHeightM: 0.75,
    buildRawGlb: async () => {
      const base = createPart();
      const cone = createPart();
      const collar = createPart();
      pushBox(base, 0, 0.03, 0, 0.38, 0.06, 0.38);
      pushCylinderY(cone, 0, 0.06, 0.75, 0, 0.15, 0.03, 12);
      pushCylinderY(collar, 0, 0.38, 0.54, 0, 0.105, 0.075, 12);
      return buildGlbFromParts('traffic_cone', [
        { part: base, material: { name: 'rubber_base', baseColor: [0.14, 0.15, 0.17, 1], metallic: 0.05, roughness: 0.88 } },
        { part: cone, material: { name: 'cone_body', baseColor: [0.98, 0.42, 0.08, 1], emissive: [0.15, 0.04, 0.0], metallic: 0.05, roughness: 0.45 } },
        { part: collar, material: { name: 'reflective_collar', baseColor: [0.96, 0.97, 0.98, 1], emissive: [0.22, 0.22, 0.22], metallic: 0.1, roughness: 0.25 } },
      ]);
    },
  },
  {
    role: 'debris_marker',
    displayName: 'Road Debris Obstruction Cluster',
    profile: 'sim-prop-lod0',
    pivot: 'ground',
    tacticalScaleDefault: 3.0,
    tintTargets: [],
    teamAccent: 'none',
    referenceHeightM: 0.85,
    buildRawGlb: async () => {
      const rock = createPart();
      const hazard = createPart();
      pushBox(rock, -0.45, 0.26, 0.15, 0.85, 0.52, 0.72);
      pushBox(rock, 0.4, 0.38, -0.1, 0.75, 0.76, 0.68);
      pushBox(rock, 0.05, 0.18, 0.55, 0.6, 0.36, 0.52);
      pushBox(hazard, 0.0, 0.42, -0.05, 1.35, 0.08, 0.22);
      return buildGlbFromParts('debris_marker', [
        { part: rock, material: { name: 'debris_rubble', baseColor: [0.48, 0.45, 0.41, 1], metallic: 0.1, roughness: 0.92 } },
        { part: hazard, material: { name: 'debris_accent', baseColor: [0.95, 0.55, 0.18, 1], emissive: [0.25, 0.1, 0.02], metallic: 0.2, roughness: 0.5 } },
      ]);
    },
  },
];
