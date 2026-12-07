import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as LibreMap } from 'maplibre-gl'
import { ShapeUtils, Vector2 } from 'three'

export interface ElevatedDeckSpec {
  id: string
  ring: Array<[number, number]>
  altitudeM: number
  colorRgba?: [number, number, number, number]
  label?: string
}

interface DeckCompiled {
  program: WebGLProgram
  aPos: number
  uAltitudeM: WebGLUniformLocation | null
  uAltitudeMerc: WebGLUniformLocation | null
  uColor: WebGLUniformLocation | null
  uProjMatrix: WebGLUniformLocation | null
  uFallbackMatrix: WebGLUniformLocation | null
  uTileMercatorCoords: WebGLUniformLocation | null
  uClippingPlane: WebGLUniformLocation | null
  uTransition: WebGLUniformLocation | null
}

interface PreparedDeckMesh {
  altitudeM: number
  altitudeMerc: number
  colorRgba: [number, number, number, number]
  verts: Float32Array
  vertexCount: number
}

const DEG2RAD = Math.PI / 180

function toMercatorXY([lon, lat]: [number, number]): [number, number] {
  const x = (lon + 180) / 360
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat))
  const y = (1 - Math.asinh(Math.tan(clamped * DEG2RAD)) / Math.PI) * 0.5
  return [x, y]
}

function triangulateDeck(spec: ElevatedDeckSpec): PreparedDeckMesh | null {
  if (!spec.ring || spec.ring.length < 3) return null
  const pts2d = spec.ring.map((p) => {
    const [mx, my] = toMercatorXY(p)
    return new Vector2(mx, my)
  })
  if (pts2d.length >= 2 && pts2d[0].distanceTo(pts2d[pts2d.length - 1]) < 1e-10) {
    pts2d.pop()
  }
  if (pts2d.length < 3) return null
  const tris = ShapeUtils.triangulateShape(pts2d, [])
  if (!tris.length) return null
  const coords: number[] = []
  for (const [ia, ib, ic] of tris) {
    const a = pts2d[ia]
    const b = pts2d[ib]
    const c = pts2d[ic]
    if (!a || !b || !c) continue
    coords.push(a.x, a.y, b.x, b.y, c.x, c.y)
  }
  const refPt = spec.ring[0]
  const altitudeMerc = MercatorCoordinate.fromLngLat([refPt[0], refPt[1]], spec.altitudeM).z
  return {
    altitudeM: spec.altitudeM,
    altitudeMerc,
    colorRgba: spec.colorRgba ?? [0.22, 0.74, 0.97, 0.38],
    verts: new Float32Array(coords),
    vertexCount: coords.length / 2,
  }
}

function compileShader(gl: WebGLRenderingContext | WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const sh = gl.createShader(type)
  if (!sh) return null
  gl.shaderSource(sh, source)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh)
    return null
  }
  return sh
}

export interface ElevatedDeckLayerHandle extends CustomLayerInterface {
  updateDecks: (decks: ElevatedDeckSpec[]) => void
}

export function createElevatedDeckLayer(initialDecks: ElevatedDeckSpec[]): ElevatedDeckLayerHandle {
  let mapRef: LibreMap | null = null
  let glRef: WebGLRenderingContext | WebGL2RenderingContext | null = null
  let canvasEl: HTMLCanvasElement | null = null
  let decks: PreparedDeckMesh[] = []
  let vertsDirty = true
  const buffers: WebGLBuffer[] = []
  const variants = new Map<string, DeckCompiled>()

  function rebuildGeometry(next: ElevatedDeckSpec[]) {
    decks = next.map(triangulateDeck).filter((d): d is PreparedDeckMesh => d !== null)
    vertsDirty = true
    mapRef?.triggerRepaint()
  }

  function handleContextLost() {
    buffers.length = 0
    variants.clear()
    vertsDirty = true
  }

  function handleContextRestored() {
    vertsDirty = true
    mapRef?.triggerRepaint()
  }

  function getOrCompile(gl: WebGLRenderingContext | WebGL2RenderingContext, input: CustomRenderMethodInput): DeckCompiled | null {
    const key = input.shaderData.variantName
    const cached = variants.get(key)
    if (cached) return cached

    const vertSrc = `#version 300 es
${input.shaderData.vertexShaderPrelude}
${input.shaderData.define}
uniform float u_altitude_m;
uniform float u_altitude_merc;
in vec2 a_pos;
void main() {
  #ifdef GLOBE
    gl_Position = projectTileFor3D(a_pos, u_altitude_m);
  #else
    gl_Position = projectTileFor3D(a_pos, u_altitude_merc);
  #endif
}`

    const fragSrc = `#version 300 es
precision highp float;
uniform vec4 u_color;
out vec4 fragColor;
void main() {
  fragColor = vec4(u_color.rgb * u_color.a, u_color.a);
}`

    const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc)
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc)
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs)
      if (fs) gl.deleteShader(fs)
      return null
    }
    const program = gl.createProgram()
    if (!program) {
      gl.deleteShader(vs)
      gl.deleteShader(fs)
      return null
    }
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program)
      return null
    }
    const compiled: DeckCompiled = {
      program,
      aPos: gl.getAttribLocation(program, 'a_pos'),
      uAltitudeM: gl.getUniformLocation(program, 'u_altitude_m'),
      uAltitudeMerc: gl.getUniformLocation(program, 'u_altitude_merc'),
      uColor: gl.getUniformLocation(program, 'u_color'),
      uProjMatrix: gl.getUniformLocation(program, 'u_projection_matrix'),
      uFallbackMatrix: gl.getUniformLocation(program, 'u_projection_fallback_matrix'),
      uTileMercatorCoords: gl.getUniformLocation(program, 'u_projection_tile_mercator_coords'),
      uClippingPlane: gl.getUniformLocation(program, 'u_projection_clipping_plane'),
      uTransition: gl.getUniformLocation(program, 'u_projection_transition'),
    }
    variants.set(key, compiled)
    return compiled
  }

  return {
    id: 'emad-elevated-decks',
    type: 'custom',
    renderingMode: '3d',
    onAdd(map, gl) {
      mapRef = map
      glRef = gl
      canvasEl = map.getCanvas()
      canvasEl.addEventListener('webglcontextlost', handleContextLost)
      canvasEl.addEventListener('webglcontextrestored', handleContextRestored)
      rebuildGeometry(initialDecks)
    },
    updateDecks(next) {
      rebuildGeometry(next)
    },
    render(gl, options) {
      if (!decks.length) {
        while (buffers.length > 0) {
          const b = buffers.pop()
          if (b) gl.deleteBuffer(b)
        }
        vertsDirty = false
        return
      }
      const prog = getOrCompile(gl, options)
      if (!prog || prog.aPos < 0) return

      while (buffers.length < decks.length) {
        const buf = gl.createBuffer()
        if (!buf) break
        buffers.push(buf)
      }
      while (buffers.length > decks.length) {
        const unused = buffers.pop()
        if (unused) gl.deleteBuffer(unused)
      }

      gl.useProgram(prog.program)
      const pd = options.defaultProjectionData
      if (prog.uProjMatrix) gl.uniformMatrix4fv(prog.uProjMatrix, false, pd.mainMatrix)
      if (prog.uFallbackMatrix) gl.uniformMatrix4fv(prog.uFallbackMatrix, false, pd.fallbackMatrix)
      if (prog.uTileMercatorCoords) gl.uniform4fv(prog.uTileMercatorCoords, pd.tileMercatorCoords)
      if (prog.uClippingPlane) gl.uniform4fv(prog.uClippingPlane, pd.clippingPlane)
      if (prog.uTransition) gl.uniform1f(prog.uTransition, pd.projectionTransition)

      gl.depthMask(false)
      gl.enableVertexAttribArray(prog.aPos)
      for (let i = 0; i < decks.length; i++) {
        const deck = decks[i]
        const buf = buffers[i]
        if (!buf || deck.vertexCount === 0) continue
        gl.bindBuffer(gl.ARRAY_BUFFER, buf)
        if (vertsDirty) {
          gl.bufferData(gl.ARRAY_BUFFER, deck.verts, gl.STATIC_DRAW)
        }
        gl.vertexAttribPointer(prog.aPos, 2, gl.FLOAT, false, 0, 0)

        // Ground shadow pass
        if (prog.uAltitudeM) gl.uniform1f(prog.uAltitudeM, 0)
        if (prog.uAltitudeMerc) gl.uniform1f(prog.uAltitudeMerc, 0)
        if (prog.uColor) gl.uniform4f(prog.uColor, 0.02, 0.05, 0.1, 0.18)
        gl.drawArrays(gl.TRIANGLES, 0, deck.vertexCount)

        // Elevated AGL deck pass
        if (prog.uAltitudeM) gl.uniform1f(prog.uAltitudeM, deck.altitudeM)
        if (prog.uAltitudeMerc) gl.uniform1f(prog.uAltitudeMerc, deck.altitudeMerc)
        if (prog.uColor) {
          gl.uniform4f(
            prog.uColor,
            deck.colorRgba[0],
            deck.colorRgba[1],
            deck.colorRgba[2],
            deck.colorRgba[3],
          )
        }
        gl.drawArrays(gl.TRIANGLES, 0, deck.vertexCount)
      }
      vertsDirty = false
      gl.disableVertexAttribArray(prog.aPos)
      gl.depthMask(true)
    },
    onRemove(_map, gl) {
      if (canvasEl) {
        canvasEl.removeEventListener('webglcontextlost', handleContextLost)
        canvasEl.removeEventListener('webglcontextrestored', handleContextRestored)
        canvasEl = null
      }
      const targetGl = gl ?? glRef
      if (targetGl) {
        for (const buf of buffers) targetGl.deleteBuffer(buf)
        for (const entry of variants.values()) targetGl.deleteProgram(entry.program)
      }
      buffers.length = 0
      variants.clear()
      decks = []
      glRef = null
      mapRef = null
    },
  }
}
