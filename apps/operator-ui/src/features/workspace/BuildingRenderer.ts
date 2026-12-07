import {
  BufferAttribute,
  BufferGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshStandardMaterial,
  ShapeUtils,
  Vector2,
} from 'three'
import type { SceneFeature } from './GeographicSceneLayers'

export type BuildingColorMode = 0 | 1 | 2 | 3

export interface BuildingMetaEntry {
  id: string
  cx: number
  cy: number
  cz: number
  h: number
  base: number
  prov: number
  area: number
}

export interface ParsedBuildingsBin {
  buildingCount: number
  positions: Float32Array
  normals: Float32Array
  attrs: Float32Array
  provenance: Uint8Array
  indices: Uint32Array
  edgePositions: Float32Array
  metadata: BuildingMetaEntry[]
}

const PROVENANCE_CODE: Record<string, number> = {
  'source-tag': 0,
  'derived-from-levels': 1,
  levels: 1,
  'derived-from-ghs-obat': 2,
  'ghs-obat': 2,
  'synthetic/derived': 3,
  derived: 3,
  unknown: 3,
}

export function provenanceCode(kind?: string): number {
  if (!kind) return 3
  return PROVENANCE_CODE[kind.trim().toLowerCase()] ?? 3
}

export function parseBuildingsBin(buffer: ArrayBuffer): ParsedBuildingsBin {
  if (buffer.byteLength < 32) {
    throw new Error('Invalid EMADBLD1 buffer')
  }
  const bytes = new Uint8Array(buffer)
  const magic = String.fromCharCode(...bytes.slice(0, 8))
  if (magic !== 'EMADBLD1') {
    throw new Error(`Invalid EMADBLD1 magic: ${magic}`)
  }
  const dv = new DataView(buffer)
  const version = dv.getUint32(8, true)
  if (version !== 1) {
    throw new Error(`Unsupported EMADBLD1 version: ${version}`)
  }
  const buildingCount = dv.getUint32(12, true)
  const vertexCount = dv.getUint32(16, true)
  const indexCount = dv.getUint32(20, true)
  const edgeVertexCount = dv.getUint32(24, true)
  const metaJsonLength = dv.getUint32(28, true)
  const provBytes = vertexCount + ((4 - (vertexCount % 4)) & 3)
  const expected =
    32 +
    vertexCount * 12 +
    vertexCount * 12 +
    vertexCount * 16 +
    provBytes +
    indexCount * 4 +
    edgeVertexCount * 12 +
    metaJsonLength
  if (buffer.byteLength !== expected) {
    throw new Error(`EMADBLD1 size mismatch: expected ${expected}, got ${buffer.byteLength}`)
  }

  let off = 32
  const positions = new Float32Array(buffer, off, vertexCount * 3)
  off += vertexCount * 12
  const normals = new Float32Array(buffer, off, vertexCount * 3)
  off += vertexCount * 12
  const attrs = new Float32Array(buffer, off, vertexCount * 4)
  off += vertexCount * 16
  const provenance = new Uint8Array(buffer, off, vertexCount)
  off += provBytes
  const indices = new Uint32Array(buffer, off, indexCount)
  off += indexCount * 4
  const edgePositions = new Float32Array(buffer, off, edgeVertexCount * 3)
  off += edgeVertexCount * 12
  const metaRaw = new TextDecoder('utf-8').decode(new Uint8Array(buffer, off, metaJsonLength))
  const metadata = JSON.parse(metaRaw) as BuildingMetaEntry[]
  return {
    buildingCount,
    positions,
    normals,
    attrs,
    provenance,
    indices,
    edgePositions,
    metadata,
  }
}

export function createArchitecturalBuildingMaterial(options?: {
  opacity?: number
  colorMode?: BuildingColorMode
}) {
  const opacity = options?.opacity ?? 0.9
  const uniforms = {
    uColorMode: { value: options?.colorMode ?? 0 },
    uSelectedBuildingId: { value: -1 },
  }
  const material = new MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.72,
    metalness: 0.1,
    transparent: opacity < 0.99,
    opacity,
    side: 2, // THREE.DoubleSide
  })
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uColorMode = uniforms.uColorMode
    shader.uniforms.uSelectedBuildingId = uniforms.uSelectedBuildingId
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
      )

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
          vec3 wallCol = vec3(0.54, 0.62, 0.68);
          vec3 roofCol = vec3(0.68, 0.74, 0.78);
          baseTint = isRoof ? roofCol : wallCol;
          if (!isRoof) {
            float floorFrac = fract(hAbove / 3.3);
            float bayFrac = fract(wallU / 2.8);
            float slab = step(floorFrac, 0.16);
            float mullion = step(bayFrac, 0.14);
            float isPane = (1.0 - slab) * (1.0 - mullion);
            baseTint = mix(baseTint * 0.94, baseTint * 0.72, isPane * 0.72);
          }
        } else if (uColorMode < 1.5) {
          float ht = clamp((bHeight - 6.0) / 54.0, 0.0, 1.0);
          baseTint = mix(vec3(0.24, 0.51, 0.66), vec3(0.95, 0.75, 0.32), ht);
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
          totalEmissiveRadiance += vec3(0.96, 0.68, 0.32) * (win * lit * 0.45);
        }
        float selGlow = 1.0 - step(0.25, abs(vBuildingAttr.w - uSelectedBuildingId));
        totalEmissiveRadiance += vec3(0.45, 0.22, 0.04) * selGlow;`,
      )
  }
  return { material, uniforms }
}

export function buildBatchedFromParsed(
  parsed: ParsedBuildingsBin,
  options?: { opacity?: number; colorMode?: BuildingColorMode; edgeOpacity?: number },
) {
  if (parsed.buildingCount === 0 || parsed.positions.length === 0) {
    const emptyGroup = new Group()
    return {
      object: emptyGroup,
      count: 0,
      metadata: parsed.metadata,
      setColorMode(_mode: BuildingColorMode) {},
      setSelectedIndex(_index: number) {},
      dispose() {
        emptyGroup.clear()
      },
    }
  }
  const geom = new BufferGeometry()
  geom.setAttribute('position', new BufferAttribute(parsed.positions, 3))
  geom.setAttribute('normal', new BufferAttribute(parsed.normals, 3))
  geom.setAttribute('aBuildingAttr', new BufferAttribute(parsed.attrs, 4))
  const provFloat = new Float32Array(parsed.provenance.length)
  for (let i = 0; i < parsed.provenance.length; i++) provFloat[i] = parsed.provenance[i]
  geom.setAttribute('aProvenance', new BufferAttribute(provFloat, 1))
  if (parsed.indices.length > 0) {
    geom.setIndex(new BufferAttribute(parsed.indices, 1))
  }
  geom.computeBoundingSphere()

  const { material, uniforms } = createArchitecturalBuildingMaterial(options)
  const mesh = new Mesh(geom, material)
  mesh.castShadow = true
  mesh.receiveShadow = true

  const group = new Group()
  group.add(mesh)

  let edgeLines: LineSegments | null = null
  if (parsed.edgePositions.length > 0) {
    const edgeGeom = new BufferGeometry()
    edgeGeom.setAttribute('position', new BufferAttribute(parsed.edgePositions, 3))
    const edgeMat = new LineBasicMaterial({
      color: 0x9ec5e6,
      transparent: true,
      opacity: options?.edgeOpacity ?? 0.24,
    })
    edgeLines = new LineSegments(edgeGeom, edgeMat)
    group.add(edgeLines)
  }

  return {
    object: group,
    count: parsed.buildingCount,
    metadata: parsed.metadata,
    setColorMode(mode: BuildingColorMode) {
      uniforms.uColorMode.value = mode
    },
    setSelectedIndex(index: number) {
      uniforms.uSelectedBuildingId.value = index >= 0 ? index : -1
    },
    dispose() {
      geom.dispose()
      material.dispose()
      if (edgeLines) {
        edgeLines.geometry.dispose()
        ;(edgeLines.material as LineBasicMaterial).dispose()
      }
      group.clear()
    },
  }
}

export function buildBatchedSceneBuildings(
  features: SceneFeature[],
  options?: { opacity?: number; colorMode?: BuildingColorMode },
) {
  const posList: number[] = []
  const normList: number[] = []
  const attrList: number[] = []
  const provList: number[] = []
  const idxList: number[] = []
  const edgeList: number[] = []
  const metadata: BuildingMetaEntry[] = []

  for (const feature of features) {
    const { geometry, paths, properties } = feature
    const metres = properties.height.metres
    if (
      !metres ||
      metres <= 0 ||
      geometry.type !== 'Polygon' ||
      paths.length !== geometry.coordinates.length ||
      paths.some((path) => path.length === 0 || path[0][0] !== path.at(-1)![0] || path[0][2] !== path.at(-1)![2])
    ) {
      continue
    }

    const outerPath = paths[0]
    const y0 = outerPath.reduce((sum, p) => sum + p[1], 0) / outerPath.length
    const y1 = y0 + metres
    const outer2d = outerPath.slice(0, -1).map(([east, , south]) => new Vector2(east, -south))
    if (outer2d.length < 3) continue
    if (ShapeUtils.isClockWise(outer2d)) outer2d.reverse()

    const holes2d = paths
      .slice(1)
      .map((ring) => {
        const pts = ring.slice(0, -1).map(([east, , south]) => new Vector2(east, -south))
        if (!ShapeUtils.isClockWise(pts)) pts.reverse()
        return pts
      })
      .filter((pts) => pts.length >= 3)

    const bIdx = metadata.length
    const prov = provenanceCode(properties.height.kind)
    const allRings = [outer2d, ...holes2d]
    for (const rPts of allRings) {
      let wallU = 0
      for (let i = 0; i < rPts.length; i++) {
        const a = rPts[i]
        const c = rPts[(i + 1) % rPts.length]
        const seg = Math.hypot(c.x - a.x, c.y - a.y)
        if (seg < 1e-4) continue
        const nx = (c.y - a.y) / seg
        const nz = (c.x - a.x) / seg
        const baseV = posList.length / 3
        posList.push(
          a.x, y0, -a.y,
          c.x, y0, -c.y,
          c.x, y1, -c.y,
          a.x, y1, -a.y,
        )
        for (let k = 0; k < 4; k++) normList.push(nx, 0, nz)
        attrList.push(
          y0, metres, wallU, bIdx,
          y0, metres, wallU + seg, bIdx,
          y0, metres, wallU + seg, bIdx,
          y0, metres, wallU, bIdx,
        )
        for (let k = 0; k < 4; k++) provList.push(prov)
        idxList.push(baseV, baseV + 1, baseV + 2, baseV, baseV + 2, baseV + 3)
        edgeList.push(a.x, y1 + 0.08, -a.y, c.x, y1 + 0.08, -c.y)
        wallU += seg
      }
    }

    const tris = ShapeUtils.triangulateShape(outer2d, holes2d)
    const flatRoofPts = [outer2d, ...holes2d].flat()
    for (const [ia, ib, ic] of tris) {
      const a = flatRoofPts[ia]
      const b = flatRoofPts[ib]
      const c = flatRoofPts[ic]
      if (!a || !b || !c) continue
      const baseV = posList.length / 3
      posList.push(a.x, y1, -a.y, b.x, y1, -b.y, c.x, y1, -c.y)
      for (let k = 0; k < 3; k++) {
        normList.push(0, 1, 0)
        attrList.push(y0, metres, -1, bIdx)
        provList.push(prov)
      }
      idxList.push(baseV, baseV + 1, baseV + 2)
    }

    const cx = outer2d.reduce((s, p) => s + p.x, 0) / outer2d.length
    const cy = outer2d.reduce((s, p) => s + p.y, 0) / outer2d.length
    metadata.push({
      id: feature.id,
      cx,
      cy: y1,
      cz: -cy,
      h: metres,
      base: y0,
      prov,
      area: Math.abs(ShapeUtils.area(outer2d)),
    })
  }

  return buildBatchedFromParsed(
    {
      buildingCount: metadata.length,
      positions: new Float32Array(posList),
      normals: new Float32Array(normList),
      attrs: new Float32Array(attrList),
      provenance: new Uint8Array(provList),
      indices: new Uint32Array(idxList),
      edgePositions: new Float32Array(edgeList),
      metadata,
    },
    options,
  )
}
