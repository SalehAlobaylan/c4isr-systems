import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import sharp from 'sharp';
import type { PivotMode } from './profiles.js';
import type { SimAssetCatalogManifest } from './sim-catalog.js';
import { TEAM_ACCENT_MATERIAL_NAME } from './team-accent.js';

export interface GlbParsedGeometry {
  hullVerts: Array<[number, number, number]>;
  hullFaces: Array<[number, number, number]>;
  accentVerts: Array<[number, number, number]>;
  accentFaces: Array<[number, number, number]>;
  materialNames: string[];
  min: [number, number, number];
  max: [number, number, number];
}

export interface ZSliceStat {
  slice: number;
  zFrom: number;
  zTo: number;
  vertexCount: number;
  widthX: number;
  heightY: number;
}

export interface OrientationInspectionReport {
  role: string;
  pivot: PivotMode;
  boundsM: {
    widthX: number;
    heightY: number;
    lengthZ: number;
    min: [number, number, number];
    max: [number, number, number];
  };
  aspectRatioWL: number;
  aspectRatioHL: number;
  pivotErrorM: number;
  hasTeamAccentPrimitive: boolean;
  materialNames: string[];
  zSlices: ZSliceStat[];
}

export interface OrientationCatalogCheckResult {
  ok: boolean;
  checked: number;
  failures: Array<{ role: string; issue: string }>;
  reports: OrientationInspectionReport[];
}

export const DEFAULT_MOBILE_ROLES = [
  'ballistic_missile',
  'cruise_missile',
  'one_way_uav',
  'decoy',
  'interceptor',
  'civilian_airliner',
  'commercial_vessel',
] as const;

export const TEAM_ACCENTED_ROLES = new Set([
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
]);

export function parseGlbGeometry(glbBytes: Buffer): GlbParsedGeometry {
  if (glbBytes.length < 28 || glbBytes.readUInt32LE(0) !== 0x46546c67) {
    throw new Error('Invalid GLB header');
  }
  const jLen = glbBytes.readUInt32LE(12);
  const jType = glbBytes.readUInt32LE(16);
  if (jType !== 0x4e4f534a) {
    throw new Error('Expected JSON chunk at start of GLB');
  }
  const gltf = JSON.parse(glbBytes.subarray(20, 20 + jLen).toString('utf8')) as {
    meshes?: Array<{
      primitives?: Array<{
        attributes?: Record<string, number>;
        indices?: number;
        material?: number;
      }>;
    }>;
    accessors?: Array<{
      bufferView: number;
      byteOffset?: number;
      componentType: number;
      count: number;
    }>;
    bufferViews?: Array<{
      byteOffset?: number;
      byteLength: number;
      byteStride?: number;
    }>;
    materials?: Array<{ name?: string }>;
  };

  let bin: Buffer = Buffer.alloc(0);
  const binHeaderOffset = 20 + jLen;
  if (binHeaderOffset + 8 <= glbBytes.length) {
    const bLen = glbBytes.readUInt32LE(binHeaderOffset);
    bin = glbBytes.subarray(binHeaderOffset + 8, binHeaderOffset + 8 + bLen);
  }

  const hullVerts: Array<[number, number, number]> = [];
  const hullFaces: Array<[number, number, number]> = [];
  const accentVerts: Array<[number, number, number]> = [];
  const accentFaces: Array<[number, number, number]> = [];
  const materialNames = new Set<string>();
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  const accessors = gltf.accessors ?? [];
  const bufferViews = gltf.bufferViews ?? [];
  const materials = gltf.materials ?? [];

  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const posAccIdx = prim.attributes?.POSITION;
      if (posAccIdx === undefined) continue;
      const pa = accessors[posAccIdx];
      const pbv = bufferViews[pa.bufferView];
      if (!pa || !pbv) continue;

      const matName =
        prim.material !== undefined && materials[prim.material]?.name
          ? String(materials[prim.material].name)
          : '';
      if (matName) materialNames.add(matName);

      const isAccent = matName === TEAM_ACCENT_MATERIAL_NAME;
      const targetVerts = isAccent ? accentVerts : hullVerts;
      const targetFaces = isAccent ? accentFaces : hullFaces;

      const stride = pbv.byteStride ?? 12;
      const pOff = (pbv.byteOffset ?? 0) + (pa.byteOffset ?? 0);
      const base = targetVerts.length;

      for (let i = 0; i < pa.count; i++) {
        const at = pOff + i * stride;
        const x = bin.readFloatLE(at);
        const y = bin.readFloatLE(at + 4);
        const z = bin.readFloatLE(at + 8);
        targetVerts.push([x, y, z]);
        if (x < min[0]) min[0] = x;
        if (y < min[1]) min[1] = y;
        if (z < min[2]) min[2] = z;
        if (x > max[0]) max[0] = x;
        if (y > max[1]) max[1] = y;
        if (z > max[2]) max[2] = z;
      }

      if (prim.indices !== undefined) {
        const ia = accessors[prim.indices];
        const ibv = bufferViews[ia.bufferView];
        if (ia && ibv) {
          const iOff = (ibv.byteOffset ?? 0) + (ia.byteOffset ?? 0);
          const isU16 = ia.componentType === 5123;
          const isU32 = ia.componentType === 5125;
          const sz = isU16 ? 2 : isU32 ? 4 : 1;
          const iStride = ibv.byteStride ?? sz;
          const idxs: number[] = [];
          for (let k = 0; k < ia.count; k++) {
            const at = iOff + k * iStride;
            const rawIdx = isU16
              ? bin.readUInt16LE(at)
              : isU32
                ? bin.readUInt32LE(at)
                : bin.readUInt8(at);
            idxs.push(rawIdx + base);
          }
          for (let k = 0; k + 2 < idxs.length; k += 3) {
            targetFaces.push([idxs[k], idxs[k + 1], idxs[k + 2]]);
          }
        }
      } else {
        for (let k = 0; k + 2 < pa.count; k += 3) {
          targetFaces.push([base + k, base + k + 1, base + k + 2]);
        }
      }
    }
  }

  if (!Number.isFinite(min[0])) {
    throw new Error('GLB contains no readable POSITION geometry');
  }

  return {
    hullVerts,
    hullFaces,
    accentVerts,
    accentFaces,
    materialNames: [...materialNames],
    min,
    max,
  };
}

export function inspectGlbOrientation(
  glbBytes: Buffer,
  role: string,
  pivot: PivotMode,
): { report: OrientationInspectionReport; geom: GlbParsedGeometry } {
  const geom = parseGlbGeometry(glbBytes);
  const { min, max } = geom;
  const widthX = Math.max(0, max[0] - min[0]);
  const heightY = Math.max(0, max[1] - min[1]);
  const lengthZ = Math.max(0, max[2] - min[2]);

  const pivotErrorM =
    pivot === 'ground'
      ? Math.max(
          Math.abs(min[0] + max[0]) * 0.5,
          Math.abs(min[1]),
          Math.abs(min[2] + max[2]) * 0.5,
        )
      : pivot === 'center'
        ? Math.max(
            Math.abs(min[0] + max[0]) * 0.5,
            Math.abs(min[1] + max[1]) * 0.5,
            Math.abs(min[2] + max[2]) * 0.5,
          )
        : 0;

  const numSlices = 5;
  const zSpan = Math.max(1e-4, lengthZ);
  const slices = Array.from({ length: numSlices }, (_, i) => ({
    slice: i,
    zFrom: Number((min[2] + (i / numSlices) * zSpan).toFixed(3)),
    zTo: Number((min[2] + ((i + 1) / numSlices) * zSpan).toFixed(3)),
    minX: Infinity,
    maxX: -Infinity,
    minY: Infinity,
    maxY: -Infinity,
    vertexCount: 0,
  }));

  for (const [x, y, z] of geom.hullVerts) {
    const idx = Math.min(numSlices - 1, Math.max(0, Math.floor(((z - min[2]) / zSpan) * numSlices)));
    const s = slices[idx];
    s.vertexCount++;
    if (x < s.minX) s.minX = x;
    if (x > s.maxX) s.maxX = x;
    if (y < s.minY) s.minY = y;
    if (y > s.maxY) s.maxY = y;
  }

  const zSlices: ZSliceStat[] = slices.map((s) => ({
    slice: s.slice,
    zFrom: s.zFrom,
    zTo: s.zTo,
    vertexCount: s.vertexCount,
    widthX: s.vertexCount > 0 ? Number((s.maxX - s.minX).toFixed(3)) : 0,
    heightY: s.vertexCount > 0 ? Number((s.maxY - s.minY).toFixed(3)) : 0,
  }));

  const report: OrientationInspectionReport = {
    role,
    pivot,
    boundsM: {
      widthX: Number(widthX.toFixed(4)),
      heightY: Number(heightY.toFixed(4)),
      lengthZ: Number(lengthZ.toFixed(4)),
      min: [Number(min[0].toFixed(4)), Number(min[1].toFixed(4)), Number(min[2].toFixed(4))],
      max: [Number(max[0].toFixed(4)), Number(max[1].toFixed(4)), Number(max[2].toFixed(4))],
    },
    aspectRatioWL: Number((widthX / Math.max(1e-4, lengthZ)).toFixed(3)),
    aspectRatioHL: Number((heightY / Math.max(1e-4, lengthZ)).toFixed(3)),
    pivotErrorM: Number(pivotErrorM.toFixed(4)),
    hasTeamAccentPrimitive: geom.materialNames.includes(TEAM_ACCENT_MATERIAL_NAME),
    materialNames: geom.materialNames,
    zSlices,
  };

  return { report, geom };
}

export function evaluateRoleInvariants(
  report: OrientationInspectionReport,
  manifestTintTargets?: string[],
): string[] {
  const issues: string[] = [];
  const { role, pivot, boundsM } = report;
  const { widthX: w, heightY: h, lengthZ: l, min, max } = boundsM;

  if (pivot === 'ground') {
    if (min[1] < -0.02 || min[1] > 0.08) {
      issues.push(`ground pivot min.y=${min[1].toFixed(4)} out of [-0.02, 0.08]`);
    }
  } else if (pivot === 'center') {
    const centerErr = Math.max(
      Math.abs(min[0] + max[0]),
      Math.abs(min[1] + max[1]),
      Math.abs(min[2] + max[2]),
    );
    if (centerErr > 0.12) {
      issues.push(`center pivot symmetry error=${centerErr.toFixed(4)} > 0.12`);
    }
  }

  if (role === 'ballistic_missile' || role === 'cruise_missile' || role === 'interceptor') {
    if (!(l > w)) {
      issues.push(`missile lengthZ (${l}m) must exceed widthX (${w}m)`);
    }
    if (w > 0.65 * l) {
      issues.push(`missile widthX/lengthZ (${(w / l).toFixed(2)}) exceeds 0.65 slender threshold`);
    }
    if (h < 0.12 * l) {
      issues.push(`missile heightY/lengthZ (${(h / l).toFixed(2)}) below 0.12 thickness floor`);
    }
  }

  if (role === 'civilian_airliner') {
    if (w < 0.55 * l || w > 1.25 * l) {
      issues.push(`airliner wingspan ratio widthX/lengthZ=${(w / l).toFixed(2)} out of [0.55, 1.25]`);
    }
    if (h > 0.45 * l) {
      issues.push(`airliner heightY/lengthZ=${(h / l).toFixed(2)} exceeds 0.45`);
    }
  }

  if (role === 'commercial_vessel') {
    if (l < 2.2 * w) {
      issues.push(`vessel lengthZ/widthX=${(l / Math.max(1e-4, w)).toFixed(2)} below 2.2 ship hull ratio`);
    }
    if (h > 0.46 * l) {
      issues.push(`vessel heightY/lengthZ=${(h / l).toFixed(2)} exceeds 0.46`);
    }
  }

  if (TEAM_ACCENTED_ROLES.has(role)) {
    if (!report.hasTeamAccentPrimitive) {
      issues.push(`missing "${TEAM_ACCENT_MATERIAL_NAME}" primitive inside GLB`);
    }
    if (manifestTintTargets && !manifestTintTargets.includes(TEAM_ACCENT_MATERIAL_NAME)) {
      issues.push(`manifest tintTargets missing "${TEAM_ACCENT_MATERIAL_NAME}"`);
    }
  }

  return issues;
}

export function verifyCatalogOrientationInvariants(
  manifestPath: string,
): OrientationCatalogCheckResult {
  const absManifest = resolve(manifestPath);
  const catalogDir = dirname(absManifest);
  const manifest = JSON.parse(readFileSync(absManifest, 'utf8')) as SimAssetCatalogManifest;
  const failures: Array<{ role: string; issue: string }> = [];
  const reports: OrientationInspectionReport[] = [];

  for (const entry of Object.values(manifest.assets)) {
    const glbPath = resolve(catalogDir, entry.file);
    if (!existsSync(glbPath)) {
      failures.push({ role: entry.role, issue: `missing GLB file ${entry.file}` });
      continue;
    }
    const raw = readFileSync(glbPath);
    const { report } = inspectGlbOrientation(raw, entry.role, entry.pivot);
    reports.push(report);
    const roleIssues = evaluateRoleInvariants(report, entry.tintTargets);
    for (const issue of roleIssues) {
      failures.push({ role: entry.role, issue });
    }
  }

  return {
    ok: failures.length === 0,
    checked: Object.keys(manifest.assets).length,
    failures,
    reports,
  };
}

function escapeXml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildFacesSvgPath(
  verts: Array<[number, number, number]>,
  faces: Array<[number, number, number]>,
  project: (v: [number, number, number]) => [number, number],
  maxDrawn = 2000,
): string {
  if (faces.length === 0) return '';
  const step = Math.max(1, Math.floor(faces.length / maxDrawn));
  const chunks: string[] = [];
  for (let i = 0; i < faces.length; i += step) {
    const [a, b, c] = faces[i];
    const va = verts[a];
    const vb = verts[b];
    const vc = verts[c];
    if (!va || !vb || !vc) continue;
    const [x0, y0] = project(va);
    const [x1, y1] = project(vb);
    const [x2, y2] = project(vc);
    chunks.push(
      `M${x0.toFixed(1)},${y0.toFixed(1)}L${x1.toFixed(1)},${y1.toFixed(1)}L${x2.toFixed(1)},${y2.toFixed(1)}Z`,
    );
  }
  return chunks.join('');
}

export async function renderOrientationContactSheet(opts: {
  catalogDir: string;
  outPngPath: string;
  roles?: string[];
  all?: boolean;
}): Promise<{
  outPngPath: string;
  rolesRendered: string[];
  check: OrientationCatalogCheckResult;
}> {
  const catalogDir = resolve(opts.catalogDir);
  const manifestPath = resolve(catalogDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as SimAssetCatalogManifest;
  const check = verifyCatalogOrientationInvariants(manifestPath);

  const available = Object.keys(manifest.assets);
  const selectedRoles = opts.roles && opts.roles.length > 0
    ? opts.roles.filter((r) => Boolean(manifest.assets[r]))
    : opts.all
      ? available
      : DEFAULT_MOBILE_ROLES.filter((r) => Boolean(manifest.assets[r]));

  if (selectedRoles.length === 0) {
    throw new Error('No matching catalog roles found to render orientation contact sheet');
  }

  const failuresByRole = new Map<string, string[]>();
  for (const f of check.failures) {
    const arr = failuresByRole.get(f.role) ?? [];
    arr.push(f.issue);
    failuresByRole.set(f.role, arr);
  }

  const colW = 340;
  const rowH = 220;
  const padX = 12;
  const headerH = 44;
  const totalW = colW * 3 + padX * 4;
  const totalH = headerH + rowH * selectedRoles.length + 12;

  const svg: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="${totalH}" style="background:#0f141d;font-family:monospace">`,
    `<text x="${padX}" y="27" fill="#ffd866" font-size="13" font-weight="bold">COL 1: TOP-DOWN (X right, +Z UP = FWD)  |  COL 2: SIDE (+Z RIGHT = FWD, +Y UP)  |  COL 3: FRONT (+X right, +Y UP, Y=0 ground)  |  AMBER = emad_team_accent</text>`,
  ];

  selectedRoles.forEach((role, ri) => {
    const entry = manifest.assets[role];
    const raw = readFileSync(resolve(catalogDir, entry.file));
    const { geom, report } = inspectGlbOrientation(raw, role, entry.pivot);
    const { min, max } = geom;
    const cx = 0.5 * (min[0] + max[0]);
    const cy = 0.5 * (min[1] + max[1]);
    const cz = 0.5 * (min[2] + max[2]);
    const span = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1e-4);
    const sc = (Math.min(colW, rowH - 36) * 0.76) / span;

    const oy = headerH + ri * rowH;
    const cyTop = oy + 32 + (rowH - 38) * 0.5;
    const c1X = padX + colW * 0.5;
    const c2X = padX * 2 + colW * 1.5;
    const c3X = padX * 3 + colW * 2.5;

    const roleIssues = failuresByRole.get(role) ?? [];
    const passed = roleIssues.length === 0;
    const borderCol = passed ? '#2e4a62' : '#ef4444';

    for (const bx of [padX, padX * 2 + colW, padX * 3 + colW * 2]) {
      svg.push(`<rect x="${bx}" y="${oy + 2}" width="${colW}" height="${rowH - 6}" rx="4" fill="#17202e" stroke="${borderCol}" stroke-width="${passed ? 1 : 2}"/>`);
    }

    const kb = (entry.bytes / 1024).toFixed(1);
    const tintLabel = entry.tintTargets.length > 0 ? entry.tintTargets.join(',') : 'none';
    const metaText = `${role} | ${report.boundsM.widthX.toFixed(2)}x${report.boundsM.heightY.toFixed(2)}x${report.boundsM.lengthZ.toFixed(2)}m (${entry.pivot}) | ${entry.triangles} tris | ${kb} KiB | tint:[${tintLabel}] | ${passed ? 'PASS' : 'FAIL: ' + roleIssues[0]}`;
    svg.push(
      `<text x="${padX + 8}" y="${oy + 20}" fill="${passed ? '#e2eefc' : '#fca5a5'}" font-size="11" font-weight="bold">${escapeXml(metaText)}</text>`,
    );

    const projTop = (v: [number, number, number]): [number, number] => [
      c1X + (v[0] - cx) * sc,
      cyTop - (v[2] - cz) * sc,
    ];
    const projSide = (v: [number, number, number]): [number, number] => [
      c2X + (v[2] - cz) * sc,
      cyTop - (v[1] - cy) * sc,
    ];
    const projFront = (v: [number, number, number]): [number, number] => [
      c3X + (v[0] - cx) * sc,
      cyTop - (v[1] - cy) * sc,
    ];

    const hTop = buildFacesSvgPath(geom.hullVerts, geom.hullFaces, projTop);
    const hSide = buildFacesSvgPath(geom.hullVerts, geom.hullFaces, projSide);
    const hFront = buildFacesSvgPath(geom.hullVerts, geom.hullFaces, projFront);
    const aTop = buildFacesSvgPath(geom.accentVerts, geom.accentFaces, projTop);
    const aSide = buildFacesSvgPath(geom.accentVerts, geom.accentFaces, projSide);
    const aFront = buildFacesSvgPath(geom.accentVerts, geom.accentFaces, projFront);

    if (hTop) svg.push(`<path d="${hTop}" fill="#5dbcf0" fill-opacity="0.72" stroke="#1f4c68" stroke-width="0.35"/>`);
    if (hSide) svg.push(`<path d="${hSide}" fill="#6ee7b7" fill-opacity="0.72" stroke="#1f5946" stroke-width="0.35"/>`);
    if (hFront) svg.push(`<path d="${hFront}" fill="#a5b4fc" fill-opacity="0.72" stroke="#31396e" stroke-width="0.35"/>`);

    if (aTop) svg.push(`<path d="${aTop}" fill="#ffb703" fill-opacity="0.95" stroke="#92400e" stroke-width="0.6"/>`);
    if (aSide) svg.push(`<path d="${aSide}" fill="#ffb703" fill-opacity="0.95" stroke="#92400e" stroke-width="0.6"/>`);
    if (aFront) svg.push(`<path d="${aFront}" fill="#ffb703" fill-opacity="0.95" stroke="#92400e" stroke-width="0.6"/>`);

    // Col 1 +Z FWD arrow (pointing UP)
    svg.push(`<line x1="${c1X}" y1="${cyTop + 74}" x2="${c1X}" y2="${cyTop - 74}" stroke="#ff4d5a" stroke-width="1.6"/>`);
    svg.push(`<polygon points="${c1X},${cyTop - 82} ${c1X - 5},${cyTop - 70} ${c1X + 5},${cyTop - 70}" fill="#ff4d5a"/>`);
    svg.push(`<text x="${c1X + 7}" y="${cyTop - 68}" fill="#ff7582" font-size="10" font-weight="bold">+Z FWD</text>`);

    // Col 2 +Z FWD arrow (pointing RIGHT)
    svg.push(`<line x1="${c2X - 115}" y1="${cyTop}" x2="${c2X + 115}" y2="${cyTop}" stroke="#ff4d5a" stroke-width="1.6"/>`);
    svg.push(`<polygon points="${c2X + 123},${cyTop} ${c2X + 111},${cyTop - 5} ${c2X + 111},${cyTop + 5}" fill="#ff4d5a"/>`);
    svg.push(`<text x="${c2X + 68}" y="${cyTop - 8}" fill="#ff7582" font-size="10" font-weight="bold">+Z FWD</text>`);

    // Col 3 Y=0 reference line (ground)
    const y0Screen = cyTop - (0 - cy) * sc;
    if (y0Screen >= oy + 28 && y0Screen <= oy + rowH - 10) {
      const fLeft = padX * 3 + colW * 2 + 12;
      const fRight = padX * 3 + colW * 3 - 12;
      svg.push(`<line x1="${fLeft}" y1="${y0Screen.toFixed(1)}" x2="${fRight}" y2="${y0Screen.toFixed(1)}" stroke="#f59e0b" stroke-dasharray="4 3" stroke-width="1.2"/>`);
      svg.push(`<text x="${fLeft + 4}" y="${(y0Screen - 4).toFixed(1)}" fill="#fbbf24" font-size="9">Y=0</text>`);
    }
  });

  svg.push('</svg>');
  const outPngPath = resolve(opts.outPngPath);
  mkdirSync(dirname(outPngPath), { recursive: true });
  await sharp(Buffer.from(svg.join('\n')), { limitInputPixels: false }).png().toFile(outPngPath);

  return { outPngPath, rolesRendered: selectedRoles, check };
}
