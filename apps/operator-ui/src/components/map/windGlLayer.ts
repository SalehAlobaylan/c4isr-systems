import type { CustomLayerInterface, CustomRenderMethodInput, Map as LibreMap } from 'maplibre-gl'
import { bakeWindStreamlines, type WindFieldSlice } from './windStreamlines.worker'

interface CompiledVariant {
  program: WebGLProgram
  aPos: number
  aPhase: number
  aSpeed: number
  uTime: WebGLUniformLocation | null
  uProjMatrix: WebGLUniformLocation | null
  uFallbackMatrix: WebGLUniformLocation | null
  uTileMercatorCoords: WebGLUniformLocation | null
  uClippingPlane: WebGLUniformLocation | null
  uTransition: WebGLUniformLocation | null
}

function compileShader(gl: WebGLRenderingContext | WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

export interface WindGlLayerHandle extends CustomLayerInterface {
  updateSlice: (slice: WindFieldSlice) => void
}

export function createWindGlLayer(initialSlice: WindFieldSlice): WindGlLayerHandle {
  let currentSlice = initialSlice
  let mapRef: LibreMap | null = null
  let glRef: WebGLRenderingContext | WebGL2RenderingContext | null = null
  let canvasEl: HTMLCanvasElement | null = null
  let vbo: WebGLBuffer | null = null
  let vertexCount = 0
  let pendingVerts: Float32Array | null = null
  let worker: Worker | null = null
  let repaintTimer: ReturnType<typeof setTimeout> | null = null
  let mounted = false
  const startTime = performance.now()
  const variants = new Map<string, CompiledVariant>()

  function prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  }

  function handleContextLost() {
    vbo = null
    variants.clear()
  }

  function handleContextRestored() {
    if (!glRef) return
    vbo = glRef.createBuffer()
    pendingVerts = bakeWindStreamlines(currentSlice)
    vertexCount = Math.floor(pendingVerts.length / 4)
    if (vbo && pendingVerts) {
      glRef.bindBuffer(glRef.ARRAY_BUFFER, vbo)
      glRef.bufferData(glRef.ARRAY_BUFFER, pendingVerts, glRef.STATIC_DRAW)
      pendingVerts = null
    }
    mapRef?.triggerRepaint()
  }

  function handleVisibilityChange() {
    if (!document.hidden && mounted) {
      mapRef?.triggerRepaint()
    }
  }

  function applyVertices(verts: Float32Array) {
    vertexCount = Math.floor(verts.length / 4)
    if (glRef && vbo) {
      glRef.bindBuffer(glRef.ARRAY_BUFFER, vbo)
      glRef.bufferData(glRef.ARRAY_BUFFER, verts, glRef.STATIC_DRAW)
      pendingVerts = null
    } else {
      pendingVerts = verts
    }
    mapRef?.triggerRepaint()
  }

  function computeSlice(slice: WindFieldSlice) {
    currentSlice = slice
    if (worker) {
      worker.postMessage(slice)
    } else {
      applyVertices(bakeWindStreamlines(slice))
    }
  }

  function scheduleNextFrame() {
    if (!mounted || repaintTimer || !mapRef || vertexCount === 0) return
    if (typeof document !== 'undefined' && document.hidden) return
    if (prefersReducedMotion()) return
    repaintTimer = setTimeout(() => {
      repaintTimer = null
      if (mounted && (typeof document === 'undefined' || !document.hidden)) {
        mapRef?.triggerRepaint()
      }
    }, 33)
  }

  function getOrCompile(gl: WebGLRenderingContext | WebGL2RenderingContext, input: CustomRenderMethodInput): CompiledVariant | null {
    const key = input.shaderData.variantName
    const existing = variants.get(key)
    if (existing) return existing

    const vertSrc = `#version 300 es
${input.shaderData.vertexShaderPrelude}
${input.shaderData.define}
in vec2 a_pos;
in float a_phase;
in float a_speed;
out float v_phase;
out float v_speed;
void main() {
  gl_Position = projectTile(a_pos);
  v_phase = a_phase;
  v_speed = a_speed;
}`

    const fragSrc = `#version 300 es
precision highp float;
uniform float u_time;
in float v_phase;
in float v_speed;
out vec4 fragColor;
void main() {
  float flow = fract(v_phase - u_time * (0.35 + 0.55 * v_speed));
  float comet = smoothstep(0.18, 0.94, flow) * (1.0 - smoothstep(0.94, 1.0, flow));
  float alpha = clamp(comet * (0.45 + 0.50 * v_speed), 0.04, 0.92);
  vec3 slowCol = vec3(0.22, 0.78, 0.96);
  vec3 fastCol = vec3(0.98, 0.78, 0.28);
  vec3 rgb = mix(slowCol, fastCol, clamp(v_speed * 1.1, 0.0, 1.0));
  fragColor = vec4(rgb * alpha, alpha);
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

    const compiled: CompiledVariant = {
      program,
      aPos: gl.getAttribLocation(program, 'a_pos'),
      aPhase: gl.getAttribLocation(program, 'a_phase'),
      aSpeed: gl.getAttribLocation(program, 'a_speed'),
      uTime: gl.getUniformLocation(program, 'u_time'),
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
    id: 'era5-wind-streamlines',
    type: 'custom',
    renderingMode: '2d',
    onAdd(map, gl) {
      mounted = true
      mapRef = map
      glRef = gl
      canvasEl = map.getCanvas()
      canvasEl.addEventListener('webglcontextlost', handleContextLost)
      canvasEl.addEventListener('webglcontextrestored', handleContextRestored)
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange)
      }
      vbo = gl.createBuffer()
      if (pendingVerts && vbo) {
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
        gl.bufferData(gl.ARRAY_BUFFER, pendingVerts, gl.STATIC_DRAW)
        pendingVerts = null
      }
      if (typeof Worker !== 'undefined') {
        try {
          worker = new Worker(new URL('./windStreamlines.worker.ts', import.meta.url), { type: 'module' })
          worker.onmessage = (event: MessageEvent<{ vertices: Float32Array }>) => {
            if (mounted && event.data?.vertices) applyVertices(event.data.vertices)
          }
          worker.onerror = () => {
            worker?.terminate()
            worker = null
            if (mounted) applyVertices(bakeWindStreamlines(currentSlice))
          }
        } catch {
          worker = null
        }
      }
      computeSlice(initialSlice)
    },
    updateSlice(slice) {
      computeSlice(slice)
    },
    render(gl, options) {
      if (!vbo || vertexCount === 0) return
      const prog = getOrCompile(gl, options)
      if (!prog || prog.aPos < 0) return

      gl.useProgram(prog.program)
      const pd = options.defaultProjectionData
      if (prog.uProjMatrix) gl.uniformMatrix4fv(prog.uProjMatrix, false, pd.mainMatrix)
      if (prog.uFallbackMatrix) gl.uniformMatrix4fv(prog.uFallbackMatrix, false, pd.fallbackMatrix)
      if (prog.uTileMercatorCoords) gl.uniform4fv(prog.uTileMercatorCoords, pd.tileMercatorCoords)
      if (prog.uClippingPlane) gl.uniform4fv(prog.uClippingPlane, pd.clippingPlane)
      if (prog.uTransition) gl.uniform1f(prog.uTransition, pd.projectionTransition)
      if (prog.uTime) gl.uniform1f(prog.uTime, (performance.now() - startTime) * 0.001)

      gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
      const stride = 16
      gl.enableVertexAttribArray(prog.aPos)
      gl.vertexAttribPointer(prog.aPos, 2, gl.FLOAT, false, stride, 0)
      if (prog.aPhase >= 0) {
        gl.enableVertexAttribArray(prog.aPhase)
        gl.vertexAttribPointer(prog.aPhase, 1, gl.FLOAT, false, stride, 8)
      }
      if (prog.aSpeed >= 0) {
        gl.enableVertexAttribArray(prog.aSpeed)
        gl.vertexAttribPointer(prog.aSpeed, 1, gl.FLOAT, false, stride, 12)
      }

      gl.drawArrays(gl.TRIANGLES, 0, vertexCount)

      gl.disableVertexAttribArray(prog.aPos)
      if (prog.aPhase >= 0) gl.disableVertexAttribArray(prog.aPhase)
      if (prog.aSpeed >= 0) gl.disableVertexAttribArray(prog.aSpeed)
      scheduleNextFrame()
    },
    onRemove(_map, gl) {
      mounted = false
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
      if (canvasEl) {
        canvasEl.removeEventListener('webglcontextlost', handleContextLost)
        canvasEl.removeEventListener('webglcontextrestored', handleContextRestored)
        canvasEl = null
      }
      if (repaintTimer) {
        clearTimeout(repaintTimer)
        repaintTimer = null
      }
      if (worker) {
        worker.terminate()
        worker = null
      }
      const targetGl = gl ?? glRef
      if (targetGl) {
        if (vbo) targetGl.deleteBuffer(vbo)
        for (const entry of variants.values()) targetGl.deleteProgram(entry.program)
      }
      vbo = null
      variants.clear()
      mapRef = null
      glRef = null
    },
  }
}
