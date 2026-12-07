import { Document, Logger, NodeIO, Primitive, type Mesh, type Node, type Scene } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dedup, dequantize, flatten, prune, simplify, weld } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptSimplifier } from 'meshoptimizer';
import sharp from 'sharp';
import {
  evaluateDimensionalTolerance,
  getProfile,
  type AssetProfile,
  type AssetProfileId,
  type DimensionalCheckResult,
  type ForwardAxis,
  type PivotMode,
  type ReferenceDimensions,
  type UpAxis,
} from './profiles.js';
import { attachTeamAccentPrimitive, type TeamAccentPreset } from './team-accent.js';
import { sha256Hex, validateStaticGltf, type EmadValidationReport } from './validator.js';

export const NORMALIZER_RECIPE_VERSION = 'emad-gltf-normalizer-v1';

export interface NormalizeOptions {
  profile?: AssetProfileId;
  pivot?: PivotMode;
  forwardAxis?: ForwardAxis;
  upAxis?: UpAxis;
  scaleFactor?: number;
  referenceDimensions?: ReferenceDimensions;
  forcePngTextures?: boolean;
  jpegQuality?: number;
  allowValidatorWarnings?: boolean;
  teamAccent?: TeamAccentPreset;
  /** Optional decal PNG buffer applied to matching material name (or first material if '*'). */
  decalTexture?: {
    materialName?: string;
    pngBytes: Buffer;
  };
}

export interface NormalizeRecipeReport {
  recipeVersion: string;
  profileId: AssetProfileId;
  inputSha256: string;
  outputSha256: string;
  inputBytes: number;
  outputBytes: number;
  inputTriangles: number;
  outputTriangles: number;
  inputVertices: number;
  outputVertices: number;
  inputTextures: number;
  outputTextures: number;
  removedExtensions: string[];
  strippedAnimations: number;
  strippedSkins: number;
  strippedCameras: number;
  strippedMorphTargets: number;
  strippedNonTrianglePrimitives: number;
  appliedScaleFactor: number;
  appliedPivotMode: PivotMode;
  appliedTranslation: [number, number, number];
  simplifyPasses: number;
  textureReencodes: Array<{
    index: number;
    fromWidth: number;
    fromHeight: number;
    toWidth: number;
    toHeight: number;
    mimeType: string;
    bytes: number;
  }>;
  dimensionalCheck: DimensionalCheckResult;
  elapsedMs: number;
}

export interface NormalizeResult {
  glb: Buffer;
  validation: EmadValidationReport;
  report: NormalizeRecipeReport;
}

type Mat4 = [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
];

function identityMat4(): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mulMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0) as Mat4;
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function nodeLocalMat4(node: Node): Mat4 {
  const m = node.getMatrix();
  return [
    m[0], m[1], m[2], m[3],
    m[4], m[5], m[6], m[7],
    m[8], m[9], m[10], m[11],
    m[12], m[13], m[14], m[15],
  ];
}

function transformPoint(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function transformNormal(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  // For uniform / rigid transforms, upper-left 3x3 normalized is exact;
  // compute cofactor matrix of upper-left 3x3 to also preserve non-uniform scale normals.
  const a00 = m[0], a01 = m[4], a02 = m[8];
  const a10 = m[1], a11 = m[5], a12 = m[9];
  const a20 = m[2], a21 = m[6], a22 = m[10];
  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  const nx = c00 * x + c01 * y + c02 * z;
  const ny = c10 * x + c11 * y + c12 * z;
  const nz = c20 * x + c21 * y + c22 * z;
  const len = Math.hypot(nx, ny, nz);
  if (!(len > 1e-12)) return [0, 1, 0];
  return [nx / len, ny / len, nz / len];
}

function orientationMat4(forwardAxis: ForwardAxis, upAxis: UpAxis): Mat4 {
  // First map upAxis -> +Y
  let m: Mat4 = identityMat4();
  if (upAxis === '+z') {
    // Rotate -90 deg around X: (x, y, z) -> (x, z, -y)
    m = [
      1, 0, 0, 0,
      0, 0, -1, 0,
      0, 1, 0, 0,
      0, 0, 0, 1,
    ];
  }
  // Then rotate around Y so forwardAxis maps to +Z
  let ry: Mat4 = identityMat4();
  if (forwardAxis === '-z') {
    // 180 deg around Y
    ry = [
      -1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, -1, 0,
      0, 0, 0, 1,
    ];
  } else if (forwardAxis === '+x') {
    // -90 deg around Y: (+1, 0, 0) -> (0, 0, +1)
    ry = [
      0, 0, 1, 0,
      0, 1, 0, 0,
      -1, 0, 0, 0,
      0, 0, 0, 1,
    ];
  } else if (forwardAxis === '-x') {
    // +90 deg around Y: (-1, 0, 0) -> (0, 0, +1)
    ry = [
      0, 0, -1, 0,
      0, 1, 0, 0,
      1, 0, 0, 0,
      0, 0, 0, 1,
    ];
  }
  return mulMat4(ry, m);
}

function countDocGeometry(doc: Document): { triangles: number; vertices: number } {
  let triangles = 0;
  let vertices = 0;
  const root = doc.getRoot();
  const scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) return { triangles: 0, vertices: 0 };

  const visit = (node: Node) => {
    const mesh = node.getMesh();
    if (mesh) {
      for (const prim of mesh.listPrimitives()) {
        if (prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
        const pos = prim.getAttribute('POSITION');
        if (!pos) continue;
        vertices += pos.getCount();
        const idx = prim.getIndices();
        triangles += Math.floor((idx ? idx.getCount() : pos.getCount()) / 3);
      }
    }
    for (const child of node.listChildren()) visit(child);
  };
  for (const child of scene.listChildren()) visit(child);
  return { triangles, vertices };
}

function ensurePrimitiveNormalsAndIndices(doc: Document, prim: Primitive): void {
  const pos = prim.getAttribute('POSITION');
  if (!pos) return;
  const count = pos.getCount();

  // Ensure Float32 POSITION array
  const rawPos = pos.getArray();
  if (!(rawPos instanceof Float32Array)) {
    const f32 = new Float32Array(count * 3);
    const tmp: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < count; i++) {
      pos.getElement(i, tmp);
      f32[i * 3] = tmp[0];
      f32[i * 3 + 1] = tmp[1];
      f32[i * 3 + 2] = tmp[2];
    }
    pos.setArray(f32);
  }

  let idx = prim.getIndices();
  if (!idx) {
    const triVerts = Math.floor(count / 3) * 3;
    const arr = triVerts > 65535 ? new Uint32Array(triVerts) : new Uint16Array(triVerts);
    for (let i = 0; i < triVerts; i++) arr[i] = i;
    idx = doc.createAccessor().setType('SCALAR').setArray(arr).setBuffer(doc.getRoot().listBuffers()[0] ?? doc.createBuffer());
    prim.setIndices(idx);
  }

  // Strip unused TANGENT attributes when material has no normalTexture (avoids Khronos validator warnings)
  const mat = prim.getMaterial();
  if (prim.getAttribute('TANGENT') && !mat?.getNormalTexture()) {
    const t = prim.getAttribute('TANGENT');
    prim.setAttribute('TANGENT', null);
    t?.dispose();
  }
  // Strip unused TEXCOORD_* attributes when material references no textures (avoids UNUSED_OBJECT warning)
  const hasAnyTexture = Boolean(
    mat?.getBaseColorTexture() ||
      mat?.getMetallicRoughnessTexture() ||
      mat?.getNormalTexture() ||
      mat?.getOcclusionTexture() ||
      mat?.getEmissiveTexture(),
  );
  if (!hasAnyTexture) {
    for (const semantic of [...prim.listSemantics()]) {
      if (semantic.startsWith('TEXCOORD_')) {
        const uv = prim.getAttribute(semantic);
        prim.setAttribute(semantic, null);
        uv?.dispose();
      }
    }
  }

  // Ensure NORMAL exists
  if (!prim.getAttribute('NORMAL')) {
    const pArr = pos.getArray() as Float32Array;
    const normals = new Float32Array(count * 3);
    const indexCount = idx.getCount();
    for (let i = 0; i + 2 < indexCount; i += 3) {
      const i0 = idx.getScalar(i);
      const i1 = idx.getScalar(i + 1);
      const i2 = idx.getScalar(i + 2);
      const ax = pArr[i1 * 3] - pArr[i0 * 3];
      const ay = pArr[i1 * 3 + 1] - pArr[i0 * 3 + 1];
      const az = pArr[i1 * 3 + 2] - pArr[i0 * 3 + 2];
      const bx = pArr[i2 * 3] - pArr[i0 * 3];
      const by = pArr[i2 * 3 + 1] - pArr[i0 * 3 + 1];
      const bz = pArr[i2 * 3 + 2] - pArr[i0 * 3 + 2];
      const nx = ay * bz - az * by;
      const ny = az * bx - ax * bz;
      const nz = ax * by - ay * bx;
      for (const vi of [i0, i1, i2]) {
        normals[vi * 3] += nx;
        normals[vi * 3 + 1] += ny;
        normals[vi * 3 + 2] += nz;
      }
    }
    for (let i = 0; i < count; i++) {
      const nx = normals[i * 3];
      const ny = normals[i * 3 + 1];
      const nz = normals[i * 3 + 2];
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12) {
        normals[i * 3] = nx / len;
        normals[i * 3 + 1] = ny / len;
        normals[i * 3 + 2] = nz / len;
      } else {
        normals[i * 3] = 0;
        normals[i * 3 + 1] = 1;
        normals[i * 3 + 2] = 0;
      }
    }
    const normAcc = doc
      .createAccessor()
      .setType('VEC3')
      .setArray(normals)
      .setBuffer(doc.getRoot().listBuffers()[0] ?? doc.createBuffer());
    prim.setAttribute('NORMAL', normAcc);
  }
}

function bakeWorldTransformsAndOrient(doc: Document, orientMat: Mat4): {
  min: [number, number, number];
  max: [number, number, number];
} {
  const root = doc.getRoot();
  const scene: Scene = root.getDefaultScene() ?? root.listScenes()[0];
  if (!scene) {
    throw new Error('glTF document contains no scene');
  }

  // Keep only the default scene so extra empty scenes do not linger.
  for (const s of root.listScenes()) {
    if (s !== scene) s.dispose();
  }
  root.setDefaultScene(scene);

  // Collect all (mesh, worldMatrix, nodeName) pairs and bake unique transformed meshes
  const bakedNodes: Node[] = [];
  const visit = (node: Node, parentMat: Mat4) => {
    const worldMat = mulMat4(parentMat, nodeLocalMat4(node));
    const mesh = node.getMesh();
    if (mesh) {
      const fullMat = mulMat4(orientMat, worldMat);
      const clonedMesh = cloneAndTransformMesh(doc, mesh, fullMat);
      if (clonedMesh.listPrimitives().length > 0) {
        const cleanNode = doc.createNode(node.getName() || undefined).setMesh(clonedMesh);
        bakedNodes.push(cleanNode);
      } else {
        clonedMesh.dispose();
      }
    }
    for (const child of node.listChildren()) {
      visit(child, worldMat);
    }
  };

  const oldChildren = [...scene.listChildren()];
  for (const child of oldChildren) {
    visit(child, identityMat4());
  }

  // Detach and dispose old scene nodes & old unreferenced meshes
  for (const child of oldChildren) {
    scene.removeChild(child);
  }
  const keepNodes = new Set(bakedNodes);
  const keepMeshes = new Set(bakedNodes.map((n) => n.getMesh()).filter((m): m is Mesh => Boolean(m)));
  for (const n of [...root.listNodes()]) {
    if (!keepNodes.has(n)) n.dispose();
  }
  for (const m of [...root.listMeshes()]) {
    if (!keepMeshes.has(m)) m.dispose();
  }
  for (const n of bakedNodes) {
    scene.addChild(n);
  }

  // Compute global AABB
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const n of bakedNodes) {
    const mesh = n.getMesh();
    if (!mesh) continue;
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const arr = pos.getArray() as Float32Array;
      for (let i = 0; i < arr.length; i += 3) {
        const x = arr[i], y = arr[i + 1], z = arr[i + 2];
        if (x < min[0]) min[0] = x;
        if (y < min[1]) min[1] = y;
        if (z < min[2]) min[2] = z;
        if (x > max[0]) max[0] = x;
        if (y > max[1]) max[1] = y;
        if (z > max[2]) max[2] = z;
      }
    }
  }
  if (!Number.isFinite(min[0])) {
    throw new Error('Normalized glTF scene contains no renderable triangle geometry');
  }
  return { min, max };
}

function cloneAndTransformMesh(doc: Document, sourceMesh: Mesh, mat: Mat4): Mesh {
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  const outMesh = doc.createMesh(sourceMesh.getName() || undefined);

  // Check determinant sign to fix triangle winding if mirrored
  const det =
    mat[0] * (mat[5] * mat[10] - mat[9] * mat[6]) -
    mat[4] * (mat[1] * mat[10] - mat[9] * mat[2]) +
    mat[8] * (mat[1] * mat[6] - mat[5] * mat[2]);
  const flipWinding = det < 0;

  for (const srcPrim of sourceMesh.listPrimitives()) {
    if (srcPrim.getMode() !== Primitive.Mode.TRIANGLES) continue;
    const srcPos = srcPrim.getAttribute('POSITION');
    if (!srcPos) continue;

    const dstPrim = doc.createPrimitive().setMode(Primitive.Mode.TRIANGLES);
    if (srcPrim.getMaterial()) dstPrim.setMaterial(srcPrim.getMaterial());

    // Copy & transform POSITION
    const vCount = srcPos.getCount();
    const outPos = new Float32Array(vCount * 3);
    const tmp: [number, number, number] = [0, 0, 0];
    for (let i = 0; i < vCount; i++) {
      srcPos.getElement(i, tmp);
      const [tx, ty, tz] = transformPoint(mat, tmp[0], tmp[1], tmp[2]);
      outPos[i * 3] = tx;
      outPos[i * 3 + 1] = ty;
      outPos[i * 3 + 2] = tz;
    }
    dstPrim.setAttribute(
      'POSITION',
      doc.createAccessor().setType('VEC3').setArray(outPos).setBuffer(buffer),
    );

    // Copy & transform NORMAL if present
    const srcNorm = srcPrim.getAttribute('NORMAL');
    if (srcNorm && srcNorm.getCount() === vCount) {
      const outNorm = new Float32Array(vCount * 3);
      for (let i = 0; i < vCount; i++) {
        srcNorm.getElement(i, tmp);
        const [nx, ny, nz] = transformNormal(mat, tmp[0], tmp[1], tmp[2]);
        outNorm[i * 3] = nx;
        outNorm[i * 3 + 1] = ny;
        outNorm[i * 3 + 2] = nz;
      }
      dstPrim.setAttribute(
        'NORMAL',
        doc.createAccessor().setType('VEC3').setArray(outNorm).setBuffer(buffer),
      );
    }

    // Preserve UV / COLOR attributes (skip JOINTS/WEIGHTS/TANGENT)
    for (const semantic of srcPrim.listSemantics()) {
      if (
        semantic === 'POSITION' ||
        semantic === 'NORMAL' ||
        semantic === 'TANGENT' ||
        semantic.startsWith('JOINTS_') ||
        semantic.startsWith('WEIGHTS_')
      ) {
        continue;
      }
      const attr = srcPrim.getAttribute(semantic);
      if (attr) {
        dstPrim.setAttribute(semantic, attr.clone());
      }
    }

    const srcIdx = srcPrim.getIndices();
    if (srcIdx) {
      const idxCopy = srcIdx.clone();
      if (flipWinding) {
        const arr = idxCopy.getArray();
        if (arr) {
          for (let i = 0; i + 2 < arr.length; i += 3) {
            const t = arr[i + 1];
            arr[i + 1] = arr[i + 2];
            arr[i + 2] = t;
          }
          idxCopy.setArray(arr);
        }
      }
      dstPrim.setIndices(idxCopy);
    }

    ensurePrimitiveNormalsAndIndices(doc, dstPrim);
    outMesh.addPrimitive(dstPrim);
  }
  return outMesh;
}

function applyScaleAndPivot(
  doc: Document,
  bounds: { min: [number, number, number]; max: [number, number, number] },
  scaleFactor: number,
  pivot: PivotMode,
): [number, number, number] {
  const sMin: [number, number, number] = [
    bounds.min[0] * scaleFactor,
    bounds.min[1] * scaleFactor,
    bounds.min[2] * scaleFactor,
  ];
  const sMax: [number, number, number] = [
    bounds.max[0] * scaleFactor,
    bounds.max[1] * scaleFactor,
    bounds.max[2] * scaleFactor,
  ];

  let tx = 0;
  let ty = 0;
  let tz = 0;
  if (pivot === 'ground') {
    tx = -0.5 * (sMin[0] + sMax[0]);
    ty = -sMin[1];
    tz = -0.5 * (sMin[2] + sMax[2]);
  } else if (pivot === 'center') {
    tx = -0.5 * (sMin[0] + sMax[0]);
    ty = -0.5 * (sMin[1] + sMax[1]);
    tz = -0.5 * (sMin[2] + sMax[2]);
  }

  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const pos = prim.getAttribute('POSITION');
      if (!pos) continue;
      const arr = pos.getArray() as Float32Array;
      const out = new Float32Array(arr.length);
      for (let i = 0; i < arr.length; i += 3) {
        out[i] = arr[i] * scaleFactor + tx;
        out[i + 1] = arr[i + 1] * scaleFactor + ty;
        out[i + 2] = arr[i + 2] * scaleFactor + tz;
      }
      pos.setArray(out);
    }
  }
  return [Number(tx.toFixed(6)), Number(ty.toFixed(6)), Number(tz.toFixed(6))];
}

function computeScaleFactor(
  bounds: { min: [number, number, number]; max: [number, number, number] },
  explicitScale: number | undefined,
  ref: ReferenceDimensions | undefined,
): number {
  if (explicitScale !== undefined && Number.isFinite(explicitScale) && explicitScale > 0) {
    return explicitScale;
  }
  const dx = bounds.max[0] - bounds.min[0];
  const dy = bounds.max[1] - bounds.min[1];
  const dz = bounds.max[2] - bounds.min[2];
  if (ref?.heightM && ref.heightM > 0 && dy > 1e-6) return ref.heightM / dy;
  if (ref?.lengthM && ref.lengthM > 0 && dz > 1e-6) return ref.lengthM / dz;
  if (ref?.widthM && ref.widthM > 0 && dx > 1e-6) return ref.widthM / dx;
  return 1.0;
}

async function optimizeTextures(
  doc: Document,
  profile: AssetProfile,
  forcePng: boolean,
  jpegQuality: number,
  extraPixelShrink = 1.0,
): Promise<NormalizeRecipeReport['textureReencodes']> {
  const textures = doc.getRoot().listTextures();
  if (textures.length === 0) return [];

  const metaList = await Promise.all(
    textures.map(async (tex, index) => {
      const img = tex.getImage();
      if (!img || img.byteLength === 0) {
        return { tex, index, width: 0, height: 0, hasAlpha: false, empty: true };
      }
      const meta = await sharp(Buffer.from(img)).metadata();
      const width = meta.width ?? 1;
      const height = meta.height ?? 1;
      const hasAlpha = Boolean(meta.hasAlpha);
      return { tex, index, width, height, hasAlpha, empty: false };
    }),
  );

  // First pass: clamp each texture to maxTextureSize
  const planned = metaList.map((m) => {
    if (m.empty) return { ...m, targetW: 0, targetH: 0 };
    const maxDim = Math.max(m.width, m.height);
    const dimScale = maxDim > profile.maxTextureSize ? profile.maxTextureSize / maxDim : 1.0;
    const scale = dimScale * extraPixelShrink;
    return {
      ...m,
      targetW: Math.max(1, Math.round(m.width * scale)),
      targetH: Math.max(1, Math.round(m.height * scale)),
    };
  });

  // Second pass: ensure sum(targetW * targetH) <= profile.maxDecodedPixels
  const totalPixels = planned.reduce((sum, p) => sum + p.targetW * p.targetH, 0);
  const pixelScale =
    totalPixels > profile.maxDecodedPixels
      ? Math.sqrt((profile.maxDecodedPixels * 0.96) / totalPixels)
      : 1.0;

  const reencodes: NormalizeRecipeReport['textureReencodes'] = [];
  for (const item of planned) {
    if (item.empty) continue;
    const raw = item.tex.getImage()!;
    const toWidth = Math.max(1, Math.min(profile.maxTextureSize, Math.floor(item.targetW * pixelScale)));
    const toHeight = Math.max(1, Math.min(profile.maxTextureSize, Math.floor(item.targetH * pixelScale)));

    let pipeline = sharp(Buffer.from(raw)).resize(toWidth, toHeight, {
      fit: 'inside',
      withoutEnlargement: true,
    });

    const usePng = forcePng || item.hasAlpha;
    let outBuf: Buffer;
    let mimeType: 'image/png' | 'image/jpeg';
    if (usePng) {
      outBuf = await pipeline.png({ compressionLevel: 9, palette: false }).toBuffer();
      mimeType = 'image/png';
    } else {
      outBuf = await pipeline.jpeg({ quality: jpegQuality, progressive: false }).toBuffer();
      mimeType = 'image/jpeg';
    }

    const outMeta = await sharp(outBuf).metadata();
    item.tex.setImage(new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength));
    item.tex.setMimeType(mimeType);
    item.tex.setURI('');

    reencodes.push({
      index: item.index,
      fromWidth: item.width,
      fromHeight: item.height,
      toWidth: outMeta.width ?? toWidth,
      toHeight: outMeta.height ?? toHeight,
      mimeType,
      bytes: outBuf.byteLength,
    });
  }
  return reencodes;
}

export async function normalizeGlb(
  inputBytes: Buffer | Uint8Array,
  options: NormalizeOptions = {},
): Promise<NormalizeResult> {
  const started = performance.now();
  await MeshoptDecoder.ready;
  await MeshoptSimplifier.ready;

  const profile = getProfile(options.profile ?? 'sim-prop-lod0');
  const pivot: PivotMode = options.pivot ?? profile.defaultPivot;
  const forwardAxis: ForwardAxis = options.forwardAxis ?? '+z';
  const upAxis: UpAxis = options.upAxis ?? '+y';
  const forcePng = options.forcePngTextures ?? false;
  const jpegQuality = options.jpegQuality ?? 86;

  const rawBuf = Buffer.isBuffer(inputBytes)
    ? inputBytes
    : Buffer.from(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
  const inputSha256 = sha256Hex(rawBuf);

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      'meshopt.decoder': MeshoptDecoder,
    });

  let doc: Document;
  if (rawBuf.length >= 4 && rawBuf.readUInt32LE(0) === 0x46546c67) {
    doc = await io.readBinary(new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength));
  } else {
    const parsedJson = JSON.parse(rawBuf.toString('utf8'));
    // Guard against external resource URIs inside glTF JSON inputs
    const checkNoExternal = (val: unknown) => {
      if (!val || typeof val !== 'object') return;
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (k === 'uri' && typeof v === 'string' && !v.startsWith('data:')) {
          throw new Error(`external_resource_denied: ${v}`);
        }
        checkNoExternal(v);
      }
    };
    checkNoExternal(parsedJson);
    doc = await io.readJSON({ json: parsedJson, resources: {} });
  }

  doc.setLogger(new Logger(Logger.Verbosity.WARN));
  const inputGeom = countDocGeometry(doc);
  const inputTextures = doc.getRoot().listTextures().length;

  // 1. Dequantize quantized attributes before stripping extensions so POSITION stays float32
  const usedNames = doc.getRoot().listExtensionsUsed().map((e) => e.extensionName);
  if (usedNames.includes('KHR_mesh_quantization')) {
    await doc.transform(dequantize());
  }

  // 2. Strip unsupported extensions (validate.mjs rejects all glTF extensions)
  const removedExtensions: string[] = [];
  for (const ext of [...doc.getRoot().listExtensionsUsed()]) {
    removedExtensions.push(ext.extensionName);
    if (ext.extensionName === 'KHR_materials_specular') {
      // Conservative PBR fallback when specular extension is removed: keep valid roughness bounds
      for (const mat of doc.getRoot().listMaterials()) {
        if (mat.getRoughnessFactor() < 0.08) {
          mat.setRoughnessFactor(0.15);
        }
      }
    }
    ext.dispose();
  }

  // Guard against glTF default metallicFactor=1.0 on baked-albedo exports (e.g. trimesh/TRELLIS)
  // that omit metallicRoughnessTexture, which otherwise render near-black without an HDRI env map.
  for (const mat of doc.getRoot().listMaterials()) {
    if (mat.getBaseColorTexture() && !mat.getMetallicRoughnessTexture() && mat.getMetallicFactor() >= 0.99) {
      mat.setMetallicFactor(0.12);
      if (mat.getRoughnessFactor() >= 0.99) {
        mat.setRoughnessFactor(0.78);
      }
    }
  }

  // 3. Strip animations, skins, cameras, morph targets, and non-triangle primitives
  const root = doc.getRoot();
  const strippedAnimations = root.listAnimations().length;
  for (const anim of [...root.listAnimations()]) anim.dispose();

  const strippedSkins = root.listSkins().length;
  for (const node of root.listNodes()) {
    if (node.getSkin()) node.setSkin(null);
    if (node.getCamera()) node.setCamera(null);
  }
  for (const skin of [...root.listSkins()]) skin.dispose();

  const strippedCameras = root.listCameras().length;
  for (const cam of [...root.listCameras()]) cam.dispose();

  let strippedMorphTargets = 0;
  let strippedNonTrianglePrimitives = 0;
  for (const mesh of root.listMeshes()) {
    for (const prim of [...mesh.listPrimitives()]) {
      if (prim.getMode() !== Primitive.Mode.TRIANGLES) {
        mesh.removePrimitive(prim);
        prim.dispose();
        strippedNonTrianglePrimitives++;
        continue;
      }
      for (const target of [...prim.listTargets()]) {
        prim.removeTarget(target);
        target.dispose();
        strippedMorphTargets++;
      }
    }
  }

  // Optional decal texture attachment (e.g., crisp reviewed Arabic signage PNG)
  if (options.decalTexture) {
    const tex = doc
      .createTexture('emad-decal')
      .setImage(new Uint8Array(options.decalTexture.pngBytes))
      .setMimeType('image/png')
      .setURI('');
    const targetName = options.decalTexture.materialName ?? '*';
    const mats = root.listMaterials();
    const targetMat =
      targetName === '*'
        ? mats[0]
        : mats.find((m) => m.getName() === targetName) ?? mats[0];
    if (targetMat) {
      targetMat.setBaseColorTexture(tex);
    }
  }

  // 4. Flatten hierarchy, bake transforms + orientation, scale to metres, snap pivot
  await doc.transform(flatten());
  const orientMat = orientationMat4(forwardAxis, upAxis);
  const rawBounds = bakeWorldTransformsAndOrient(doc, orientMat);
  const appliedScaleFactor = computeScaleFactor(rawBounds, options.scaleFactor, options.referenceDimensions);
  const appliedTranslation = applyScaleAndPivot(doc, rawBounds, appliedScaleFactor, pivot);

  // 5. Weld and iteratively simplify geometry to fit profile triangle & vertex caps
  // (Reserve triangle/vertex headroom when attaching an untextured team-accent primitive.)
  const reserveTris = options.teamAccent && options.teamAccent !== 'none' ? 120 : 0;
  const reserveVerts = options.teamAccent && options.teamAccent !== 'none' ? 200 : 0;
  const maxTrisBudget = Math.max(12, profile.maxTriangles - reserveTris);
  const maxVertsBudget = Math.max(24, profile.maxVertices - reserveVerts);

  await doc.transform(weld());
  let simplifyPasses = 0;
  let geomNow = countDocGeometry(doc);
  const errorLadder = [profile.simplifyError, 0.02, 0.05, 0.15, 0.4, 1.0];
  while (
    (geomNow.triangles > maxTrisBudget || geomNow.vertices > maxVertsBudget) &&
    simplifyPasses < errorLadder.length
  ) {
    const triRatio = Math.min(0.95, (maxTrisBudget * 0.92) / Math.max(1, geomNow.triangles));
    const vertRatio = Math.min(0.95, (maxVertsBudget * 0.92) / Math.max(1, geomNow.vertices));
    const ratio = Math.max(0.02, Math.min(triRatio, vertRatio));
    await doc.transform(
      simplify({
        simplifier: MeshoptSimplifier,
        ratio,
        error: errorLadder[simplifyPasses],
        lockBorder: simplifyPasses < 4,
      }),
    );
    simplifyPasses++;
    geomNow = countDocGeometry(doc);
  }

  // Fallback for UV-chart-fragmented meshes (e.g. xatlas photogrammetry/TRELLIS outputs) where
  // attribute-locked edge collapse stalls above budget: simplify geometry across UV borders directly.
  if (geomNow.triangles > maxTrisBudget || geomNow.vertices > maxVertsBudget) {
    const scaleRatio = Math.min(
      (maxTrisBudget * 0.9) / Math.max(1, geomNow.triangles),
      (maxVertsBudget * 0.9) / Math.max(1, geomNow.vertices),
    );
    for (const mesh of doc.getRoot().listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        if (prim.getMode() !== Primitive.Mode.TRIANGLES) continue;
        ensurePrimitiveNormalsAndIndices(doc, prim);
        const pos = prim.getAttribute('POSITION');
        const idx = prim.getIndices();
        if (!pos || !idx) continue;
        const posArr = pos.getArray() as Float32Array;
        const rawIdx = idx.getArray();
        if (!rawIdx) continue;
        const u32 = rawIdx instanceof Uint32Array ? rawIdx : Uint32Array.from(rawIdx);
        const curTris = Math.floor(u32.length / 3);
        const targetTris = Math.max(12, Math.floor(curTris * scaleRatio));
        const targetIndices = targetTris * 3;
        let nextIndices: Uint32Array = u32;
        for (const err of [0.05, 0.15, 0.35]) {
          const [cand] = MeshoptSimplifier.simplify(nextIndices, posArr, 3, targetIndices, err);
          if (cand.length >= 36) nextIndices = cand;
          if (nextIndices.length <= targetIndices * 1.08) break;
        }
        if (nextIndices.length > targetIndices * 1.08) {
          const [sloppy] = MeshoptSimplifier.simplifySloppy(nextIndices, posArr, 3, null, targetIndices, 0.25);
          if (sloppy.length >= 36) nextIndices = sloppy;
        }
        const finalArr =
          pos.getCount() <= 65535 ? Uint16Array.from(nextIndices) : Uint32Array.from(nextIndices);
        idx.setArray(finalArr);
      }
    }
    await doc.transform(prune());
    simplifyPasses++;
    geomNow = countDocGeometry(doc);
  }

  // Prune any orphaned vertices left by simplification before measuring hull bounds for team accents
  await doc.transform(prune());
  geomNow = countDocGeometry(doc);

  // Attach compact emissive team-accent IFF geometry AFTER simplification so meshopt never degrades it
  if (options.teamAccent && options.teamAccent !== 'none') {
    attachTeamAccentPrimitive(doc, options.teamAccent);
    geomNow = countDocGeometry(doc);
  }

  if (geomNow.triangles > profile.maxTriangles || geomNow.vertices > profile.maxVertices) {
    throw new Error(
      `Normalized geometry still exceeds ${profile.id} budget (${geomNow.triangles} tris / ${geomNow.vertices} verts vs max ${profile.maxTriangles} / ${profile.maxVertices})`,
    );
  }

  // 6. Optimize textures with sharp and ensure clean normals before final dedup+prune
  let textureReencodes = await optimizeTextures(doc, profile, forcePng, jpegQuality, 1.0);
  await doc.transform(dedup(), prune());
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      ensurePrimitiveNormalsAndIndices(doc, prim);
    }
  }
  await doc.transform(prune());
  for (const buf of [...doc.getRoot().listBuffers()]) {
    if (buf.listParents().length <= 1) buf.dispose();
  }
  doc.getRoot().getAsset().generator = `${NORMALIZER_RECIPE_VERSION} (${profile.id})`;

  const writer = new NodeIO(); // Zero extensions registered => guarantees clean core glTF 2.0
  let glbUint8 = await writer.writeBinary(doc);

  // If byte size still exceeds profile budget due to textures, do one tighter texture shrink pass
  if (glbUint8.byteLength > profile.maxBytes && doc.getRoot().listTextures().length > 0) {
    textureReencodes = await optimizeTextures(doc, profile, false, Math.min(jpegQuality, 76), 0.65);
    await doc.transform(dedup(), prune());
    glbUint8 = await writer.writeBinary(doc);
  }

  const glb = Buffer.from(glbUint8.buffer, glbUint8.byteOffset, glbUint8.byteLength);
  if (glb.byteLength > profile.maxBytes) {
    throw new Error(
      `Normalized GLB size (${glb.byteLength} bytes) exceeds ${profile.id} limit (${profile.maxBytes} bytes)`,
    );
  }

  // 7. Mandatory EMAD static validator gate (apps/emad-asset-validator/validate.mjs)
  const validation = await validateStaticGltf(glb, 'model/gltf-binary');
  if (!options.allowValidatorWarnings && validation.warnings.length > 0) {
    throw new Error(`Normalized GLB emitted validator warnings: ${validation.warnings.join(', ')}`);
  }

  const dimensionalCheck = evaluateDimensionalTolerance(validation.bounds, options.referenceDimensions);
  const outputSha256 = sha256Hex(glb);

  const report: NormalizeRecipeReport = {
    recipeVersion: NORMALIZER_RECIPE_VERSION,
    profileId: profile.id,
    inputSha256,
    outputSha256,
    inputBytes: rawBuf.byteLength,
    outputBytes: glb.byteLength,
    inputTriangles: inputGeom.triangles,
    outputTriangles: validation.triangles,
    inputVertices: inputGeom.vertices,
    outputVertices: validation.vertices,
    inputTextures,
    outputTextures: validation.textureCount,
    removedExtensions: [...new Set(removedExtensions)],
    strippedAnimations,
    strippedSkins,
    strippedCameras,
    strippedMorphTargets,
    strippedNonTrianglePrimitives,
    appliedScaleFactor: Number(appliedScaleFactor.toFixed(6)),
    appliedPivotMode: pivot,
    appliedTranslation,
    simplifyPasses,
    textureReencodes,
    dimensionalCheck,
    elapsedMs: Math.round(performance.now() - started),
  };

  return { glb, validation, report };
}
