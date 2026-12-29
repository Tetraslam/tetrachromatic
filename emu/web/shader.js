// web/shader.js — display output for the emulator.
//
// createDisplay(canvas) -> { draw(rgbaUint8Array, gridBoolean), destroy(), getCanvas() }
//
// Primary path: WebGL2 fullscreen pass rendering the 160x144 RGBA framebuffer
// with crisp integer-aligned nearest sampling and a ModRetro Chromatic style
// LCD simulation: a subtle luminance-neutral RGB subpixel triad (15-18%,
// tapered by channel headroom so white stays pure white), square pixel-gap
// darkening, gentle scanlines, backlight bloom and a faint vertical gradient.
// Turning the grid off bypasses all effects for an exact RGB preview.
//
// Fallback path: Canvas2D when WebGL2 is unavailable or shader setup fails (an
// offscreen 160x144 canvas scaled with imageSmoothingEnabled = false, plus a
// cached 1px overlay for the optional grid / scanline lines). Because a canvas
// that has returned a webgl2 context can never return a 2d one, the fallback
// swaps in a fresh <canvas> element with the same identity; use getCanvas() if
// you need the live node. Grid off draws the exact RGB bytes with no effects.
// The last uploaded frame is cached and repainted after webglcontextrestored.
//
// Colour transforms happen in the core; this file only displays RGBA bytes.

const PIXEL_W = 160;
const PIXEL_H = 144;
const PIXEL_BYTES = PIXEL_W * PIXEL_H * 4; // 92160
const BACKDROP_RGB = 'rgb(7,8,10)';
const BACKDROP = [7 / 255, 8 / 255, 10 / 255]; // opaque near-black letterbox

const VERT_GLSL = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FRAG_TRIAD_GLSL = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uTex;
uniform int uScale;      // integer physical pixels per emulator pixel
uniform ivec2 uOrigin;   // physical offset from canvas top-left to image
uniform int uCanvasH;    // canvas backing height in physical pixels
uniform float uGrid;     // 0 = triad/gap grid off, 1 = on

out vec4 fragColor;

const ivec2 IRES = ivec2(160, 144);
const float TAU = 6.28318530718;

vec3 fetchCell(ivec2 p) {
  return texelFetch(uTex, clamp(p, ivec2(0), IRES - 1), 0).rgb;
}

float edgeMask(float f, float w) {
  return smoothstep(0.0, w, f) * smoothstep(0.0, w, 1.0 - f);
}

void main() {
  // Integer physical pixel index inside the backing store, then top-down
  // coordinates relative to the image origin. No half-pixel sampling drift.
  ivec2 frag = ivec2(gl_FragCoord.xy);
  int px = frag.x - uOrigin.x;
  int py = (uCanvasH - 1 - frag.y) - uOrigin.y;
  int s = max(uScale, 1);

  ivec2 cell = ivec2(px / s, py / s);
  ivec2 ip = clamp(cell, ivec2(0), IRES - 1);
  vec3 base = fetchCell(ip);
  if (uGrid < 0.5) {
    fragColor = vec4(base, 1.0);
    return;
  }

  float sf = float(s);
  // Local position inside the emulator pixel, in units of that pixel.
  vec2 local = vec2(float(px - cell.x * s), float(py - cell.y * s)) + 0.5;
  vec2 f = local / sf;

  float grid = clamp(uGrid, 0.0, 1.0);
  float detail = clamp((sf - 1.0) / 2.0, 0.0, 1.0); // 0 @1x, 0.5 @2x, 1 @>=3x
  float gapOn = grid * detail;
  float triOn = grid * clamp(sf - 2.0, 0.0, 1.0);   // triad only at >=3x
  // Triad depth: 15% at 3x, rising smoothly to 18% at >=4x.
  float triStr = triOn * mix(0.15, 0.18, clamp(sf - 3.0, 0.0, 1.0));

  // --- RGB subpixel triad (luminance-neutral, headroom-safe) ----------
  // Three vertical subpixel columns per emulator pixel. c is each column's
  // share of the pixel, normalized to sum 1 so subpixel gaps cannot bias the
  // mean; w = 3c - 1 is a zero-mean weight per channel: +2 in the channel's
  // own column, -1 in the other two. Depth is tapered by each channel's
  // remaining headroom (1 - base), so:
  //   * white (base == 1) is untouched: pure crisp white, no chroma cast;
  //   * the mean gain across the three columns is exactly 1.0 per channel;
  //   * the peak gain never pushes base above 1.0 for any base in [0, 1],
  //     so there is no overbright clipping at any scale or colour.
  vec3 cov;
  float hw = 0.5 / sf;
  const float SUB_GAP = 0.10;
  for (int k = 0; k < 3; k++) {
    float a = (float(k) + SUB_GAP * 0.5) / 3.0;
    float b = (float(k + 1) - SUB_GAP * 0.5) / 3.0;
    cov[k] = smoothstep(a - hw, a + hw, f.x) * (1.0 - smoothstep(b - hw, b + hw, f.x));
  }
  vec3 c = cov / max(cov.r + cov.g + cov.b, 1e-3);
  vec3 triadW = 3.0 * c - 1.0;
  vec3 col = base * (1.0 + triStr * triadW * (1.0 - base));

  // Subpixel gap darkening between the three columns: kept faint so the
  // triad reads as LCD texture, not as stripes.
  float slotF = fract(f.x * 3.0);
  float subGap = mix(0.90, 1.0, edgeMask(slotF, 0.34));
  col *= mix(1.0, subGap, triOn);

  // --- emulator pixel gap (black matrix) darkening --------------------
  // Gap thickness scales with the pixel pitch (GAP_HALF of an emulator
  // pixel each side); bright pixels fill the gap slightly more than dark ones.
  float lum = dot(base, vec3(0.299, 0.587, 0.114));
  float gapDark = mix(0.78, 0.90, lum);
  vec2 dpx = min(f, 1.0 - f) * sf; // physical px from the nearest pixel seam
  float gapHalf = 0.07 * sf;
  float insideX = smoothstep(gapHalf, gapHalf + 1.0, dpx.x);
  float insideY = smoothstep(gapHalf, gapHalf + 1.0, dpx.y);
  float gapFactor = mix(gapDark, 1.0, min(insideX, insideY));
  col *= mix(1.0, gapFactor, gapOn);

  // --- subtle scanline (row seam modulation) --------------------------
  // The mid-row compensation is capped at 1.0 so white never overbrightens.
  float scanStr = mix(0.045, 0.075, grid);
  float seam = 0.5 + 0.5 * cos(TAU * f.y); // 1 at row seam, 0 mid-row
  col *= min(1.0, (1.0 - scanStr * seam) * (1.0 + 0.5 * scanStr));

  // Faint vertical backlight gradient: slightly brighter top, never > 1.
  float vpos = clamp(float(py + uOrigin.y) / float(144 * s), 0.0, 1.0);
  col *= 1.0 - 0.02 * vpos;

  // --- subtle additive backlight bloom from 4 neighbours --------------
  // Added after darkening so gaps still glow from their own pixel's light;
  // additive only, so edges never blur. Gated by remaining headroom so
  // near-white pixels cannot clip or pick up a neighbour's chroma.
  vec3 halo = 0.26 * (fetchCell(ip + ivec2(-1, 0)) + fetchCell(ip + ivec2(1, 0)))
            + 0.12 * (fetchCell(ip + ivec2(0, -1)) + fetchCell(ip + ivec2(0, 1)));
  float headroom = 1.0 - clamp(max(col.r, max(col.g, col.b)), 0.0, 1.0);
  col += halo * 0.085 * headroom;

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

const FRAG_PLAIN_GLSL = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uTex;
uniform int uScale;
uniform ivec2 uOrigin;
uniform int uCanvasH;
uniform float uGrid;

out vec4 fragColor;

void main() {
  ivec2 frag = ivec2(gl_FragCoord.xy);
  int px = frag.x - uOrigin.x;
  int py = (uCanvasH - 1 - frag.y) - uOrigin.y;
  int s = max(uScale, 1);
  ivec2 ip = clamp(ivec2(px / s, py / s), ivec2(0), ivec2(159, 143));
  fragColor = vec4(texelFetch(uTex, ip, 0).rgb, 1.0);
}
`;

function compileShader(gl, type, source) {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function linkProgram(gl, fragSource) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_GLSL);
  if (!vs) return null;
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSource);
  if (!fs) {
    gl.deleteShader(vs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

export function createDisplay(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function') {
    throw new TypeError('createDisplay(canvas): a canvas element is required');
  }

  let destroyed = false;
  let gl = null;
  let res = null; // { program, texture, vao, uniform locations, triad }
  let glLost = false;
  let ctx2d = null;
  let fallback = null; // { off, offCtx, imgData, overlay, overlayKey }
  let resizeObserver = null;
  let dprQuery = null;
  let intrinsicMode = false;
  let prevImageRendering = null;
  let styleTouched = false;
  let webglContextCreated = false; // this node has been bound to WebGL
  let deadGL = null; // context from a failed GL path, released on swap
  let lastFrame = null; // private copy of the last frame uploaded to GL

  // Cache for non-Uint8Array / subarray views of the framebuffer.
  let viewBuf = null;
  let viewOff = -1;
  let viewLen = -1;
  let viewOut = null;

  // Physical layout inside the canvas backing store: 160*scale x 144*scale
  // image, centred at integer physical pixel offsets.
  const layout = {
    scale: 1,
    originX: 0,
    originY: 0,
    width: PIXEL_W,
    height: PIXEL_H,
  };

  const layoutKey = (grid) =>
    `${canvas.width}x${canvas.height}:${layout.originX},${layout.originY}:${layout.scale}:${grid ? 1 : 0}`;

  function applyCanvasSize(cw, ch) {
    cw = Math.max(1, cw | 0);
    ch = Math.max(1, ch | 0);
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
  }

  function setLayout(cw, ch, scale) {
    layout.scale = scale;
    layout.width = PIXEL_W * scale;
    layout.height = PIXEL_H * scale;
    layout.originX = Math.floor((cw - layout.width) / 2);
    layout.originY = Math.floor((ch - layout.height) / 2);
  }

  function rectSize() {
    if (typeof canvas.getBoundingClientRect === 'function') {
      try {
        const r = canvas.getBoundingClientRect();
        return [r.width, r.height];
      } catch (_) { /* ignore */ }
    }
    return [canvas.clientWidth || 0, canvas.clientHeight || 0];
  }

  let lastGrid = false;
  function syncSize() {
    const w = canvas.width, h = canvas.height;
    measure();
    // A backing-store resize clears even a paused screen. Redraw the cached
    // frame (or leave the retained texture/offscreen untouched when none yet).
    if (w !== canvas.width || h !== canvas.height) draw(lastFrame, lastGrid);
  }

  function measure() {
    if (destroyed) return;
    const dims = rectSize();
    const cssW = dims[0];
    const cssH = dims[1];

    if (!(cssW > 0) || !(cssH > 0)) {
      // Detached / hidden canvas: keep a sane 1x backing store.
      applyCanvasSize(PIXEL_W, PIXEL_H);
      intrinsicMode = false;
      setLayout(canvas.width, canvas.height, 1);
      return;
    }

    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;

    if (intrinsicMode) {
      // The canvas has no author CSS size, so its CSS box tracks its backing
      // store. Scale in CSS pixels only; multiplying by DPR here would grow
      // the backing store on every resize pass.
      const k = Math.max(1, Math.floor(Math.min(cssW / PIXEL_W, cssH / PIXEL_H)));
      applyCanvasSize(PIXEL_W * k, PIXEL_H * k);
      setLayout(canvas.width, canvas.height, k);
      return;
    }

    const physW = Math.max(1, Math.round(cssW * dpr));
    const physH = Math.max(1, Math.round(cssH * dpr));
    const scale = Math.max(1, Math.floor(Math.min(physW / PIXEL_W, physH / PIXEL_H)));
    applyCanvasSize(physW, physH);
    setLayout(physW, physH, scale);

    // Detect an intrinsically-sized canvas (backing store just became the CSS
    // size while DPR > 1) so the DPR-scaled backing store cannot feed back
    // into the CSS size and grow without bound.
    if (dpr > 1.01) {
      const after = rectSize();
      if (Math.abs(after[0] - canvas.width) < 0.5 &&
          Math.abs(after[1] - canvas.height) < 0.5) {
        intrinsicMode = true;
        const k = Math.max(1, Math.floor(Math.min(canvas.width / PIXEL_W, canvas.height / PIXEL_H)));
        applyCanvasSize(PIXEL_W * k, PIXEL_H * k);
        setLayout(canvas.width, canvas.height, k);
      }
    }
  }

  // --- framebuffer view ------------------------------------------------
  function toByteView(rgba) {
    if (!rgba || typeof rgba !== 'object') return null;

    let buf = null;
    let off = 0;
    let len = 0;
    if (ArrayBuffer.isView(rgba)) {
      try {
        buf = rgba.buffer;
        off = rgba.byteOffset;
        len = rgba.byteLength;
      } catch (_) {
        return null;
      }
      if (!(len >= PIXEL_BYTES)) return null;
      if (rgba instanceof Uint8Array && off === 0 && len === PIXEL_BYTES) return rgba;
    } else if (rgba instanceof ArrayBuffer) {
      try {
        len = rgba.byteLength;
      } catch (_) {
        return null;
      }
      if (!(len >= PIXEL_BYTES)) return null;
      buf = rgba;
    } else {
      return null;
    }

    if (buf === viewBuf && off === viewOff && len === viewLen && viewOut) return viewOut;
    try {
      viewOut = new Uint8Array(buf, off, PIXEL_BYTES);
      viewBuf = buf;
      viewOff = off;
      viewLen = len;
      return viewOut;
    } catch (_) {
      return null;
    }
  }

  // --- canvas node replacement (WebGL -> Canvas2D fallback) -------------
  // Once getContext('webgl2') succeeds on a canvas element it is permanently
  // bound to WebGL and can never return a 2d context. Fall back on a fresh
  // element; every closure below reads the rebound `canvas` binding.
  function copyCanvasIdentity(old, fresh) {
    try {
      if (typeof old.id === 'string' && old.id) fresh.id = old.id;
      if (typeof old.className === 'string' && old.className) fresh.className = old.className;
    } catch (_) { /* ignore */ }
    let iterated = false;
    try {
      const attrs = old.attributes;
      if (attrs && typeof attrs.length === 'number' && typeof fresh.setAttribute === 'function') {
        for (let i = 0; i < attrs.length; i++) {
          const a = attrs[i];
          if (!a || typeof a.name !== 'string') continue;
          const name = a.name;
          if (name === 'style' || name === 'width' || name === 'height' ||
              name === 'id' || name === 'class') continue;
          try { fresh.setAttribute(name, a.value); } catch (_) { /* ignore */ }
        }
        iterated = true;
      }
    } catch (_) { /* ignore */ }
    try {
      if (typeof old.getAttribute === 'function' && typeof fresh.setAttribute === 'function') {
        const label = old.getAttribute('aria-label');
        if (label != null) fresh.setAttribute('aria-label', label);
        if (!iterated) {
          for (const name of ['role', 'title', 'tabindex']) {
            const val = old.getAttribute(name);
            if (val != null) fresh.setAttribute(name, val);
          }
        }
      }
    } catch (_) { /* ignore */ }
    try {
      if (old.dataset && typeof old.dataset === 'object') {
        for (const k of Object.keys(old.dataset)) {
          try { fresh.dataset[k] = old.dataset[k]; } catch (_) { /* ignore */ }
        }
      }
    } catch (_) { /* ignore */ }
  }

  function makeFreshCanvas() {
    const old = canvas;
    let fresh = null;
    let dom = false;
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      try {
        fresh = document.createElement('canvas');
        dom = !!fresh;
      } catch (_) {
        fresh = null;
      }
    }
    if (!fresh && typeof OffscreenCanvas === 'function') {
      try {
        fresh = new OffscreenCanvas(Math.max(1, old.width | 0), Math.max(1, old.height | 0));
      } catch (_) {
        fresh = null;
      }
    }
    if (!fresh) return null;
    if (!dom) return fresh; // OffscreenCanvas (worker): no attributes/style/parent

    copyCanvasIdentity(old, fresh);

    try {
      fresh.width = Math.max(1, old.width | 0);
      fresh.height = Math.max(1, old.height | 0);
    } catch (_) { /* ignore */ }

    // Copy inline style (including any imageRendering already applied) and keep
    // crisp CSS scaling on the fresh node.
    try {
      if (fresh.style) {
        if (old.style && typeof old.style.cssText === 'string' && old.style.cssText) {
          fresh.style.cssText = old.style.cssText;
        }
        if (fresh.style.imageRendering !== 'pixelated') {
          fresh.style.imageRendering = 'pixelated';
          styleTouched = true;
        }
      }
    } catch (_) { /* ignore */ }
    return fresh;
  }

  function replaceCanvasForFallback(oldGL) {
    let fresh = null;
    try { fresh = makeFreshCanvas(); } catch (_) { fresh = null; }
    if (!fresh) return false;

    const old = canvas;
    let parent = null;
    try { parent = old.parentNode || null; } catch (_) { parent = null; }
    if (parent) {
      if (typeof parent.replaceChild !== 'function') return false;
      try { parent.replaceChild(fresh, old); } catch (_) { return false; }
    }
    // Detached canvas (parent === null): skip replaceChild, still rebind.

    // Release the old node's WebGL bindings only after a safe swap.
    try {
      if (typeof old.removeEventListener === 'function') {
        old.removeEventListener('webglcontextlost', onContextLost, false);
        old.removeEventListener('webglcontextrestored', onContextRestored, false);
      }
    } catch (_) { /* ignore */ }
    try {
      if (oldGL && typeof oldGL.getExtension === 'function') {
        const ext = oldGL.getExtension('WEBGL_lose_context');
        if (ext && typeof ext.loseContext === 'function') ext.loseContext();
      }
    } catch (_) { /* ignore */ }

    canvas = fresh; // rebind: all closures read this binding

    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
        resizeObserver.observe(canvas);
      } catch (_) { /* ignore */ }
    }
    return true;
  }

  // --- WebGL2 ----------------------------------------------------------
  function buildGLResources() {
    if (!gl) return null;
    let program = linkProgram(gl, FRAG_TRIAD_GLSL);
    let triad = true;
    if (!program) {
      program = linkProgram(gl, FRAG_PLAIN_GLSL);
      triad = false;
    }
    if (!program) return null;

    const texture = gl.createTexture();
    const vao = gl.createVertexArray();
    if (!texture || !vao) {
      if (texture) gl.deleteTexture(texture);
      if (vao) gl.deleteVertexArray(vao);
      gl.deleteProgram(program);
      return null;
    }

    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, PIXEL_W, PIXEL_H, 0,
                  gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    gl.bindVertexArray(vao);
    gl.bindVertexArray(null);

    return {
      program,
      texture,
      vao,
      triad,
      uTex: gl.getUniformLocation(program, 'uTex'),
      uScale: gl.getUniformLocation(program, 'uScale'),
      uOrigin: gl.getUniformLocation(program, 'uOrigin'),
      uCanvasH: gl.getUniformLocation(program, 'uCanvasH'),
      uGrid: gl.getUniformLocation(program, 'uGrid'),
    };
  }

  function freeGLResources(r) {
    if (!gl || !r) return;
    try {
      if (r.texture) gl.deleteTexture(r.texture);
      if (r.vao) gl.deleteVertexArray(r.vao);
      if (r.program) gl.deleteProgram(r.program);
    } catch (_) { /* context already gone */ }
  }

  function drawGL(rgba, grid) {
    if (!gl || !res || glLost) return;
    try {
      if (typeof gl.isContextLost === 'function' && gl.isContextLost()) return;
      const ch = canvas.height;

      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.SCISSOR_TEST);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.DITHER);
      gl.clearColor(BACKDROP[0], BACKDROP[1], BACKDROP[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const bytes = toByteView(rgba);
      if (bytes) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, res.texture);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PIXEL_W, PIXEL_H,
                         gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        // Private copy of the last uploaded frame so a context restore (or a
        // cleared texture) can repaint without waiting for the next frame.
        if (!lastFrame) {
          try { lastFrame = new Uint8Array(PIXEL_BYTES); } catch (_) { lastFrame = null; }
        }
        if (lastFrame && bytes !== lastFrame) lastFrame.set(bytes);
      }

      gl.useProgram(res.program);
      gl.bindVertexArray(res.vao);
      gl.uniform1i(res.uTex, 0);
      gl.uniform1i(res.uScale, layout.scale);
      gl.uniform2i(res.uOrigin, layout.originX, layout.originY);
      gl.uniform1i(res.uCanvasH, ch);
      gl.uniform1f(res.uGrid, grid ? 1 : 0);
      gl.viewport(layout.originX, ch - layout.originY - layout.height,
                  layout.width, layout.height);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    } catch (_) {
      /* never throw into the caller's frame loop */
    }
  }

  // --- Canvas2D fallback ----------------------------------------------
  function buildOverlay(grid) {
    const cw = canvas.width;
    const ch = canvas.height;
    const ov = fallback.overlay;
    if (!ov) return;
    if (ov.width !== cw) ov.width = cw;
    if (ov.height !== ch) ov.height = ch;
    let octx = null;
    try {
      octx = ov.getContext('2d');
    } catch (_) { /* ignore */ }
    if (!octx) return;
    octx.clearRect(0, 0, cw, ch);

    const s = layout.scale;
    const detail = Math.max(0, Math.min(1, (s - 1) / 2));

    // Grid and scanline overlay is drawn only when the grid is on:
    // grid === false must be a 100% pure exact-RGB preview.
    if (grid && detail > 0) {
      // Subtle scanline on the bottom device row of each pixel row.
      const lineAlpha = 0.06 * detail;
      if (lineAlpha > 0) {
        octx.fillStyle = `rgba(0,0,0,${lineAlpha.toFixed(3)})`;
        for (let r = 1; r < PIXEL_H; r++) {
          const y = layout.originY + r * s - 1;
          if (y >= 0 && y < ch) octx.fillRect(layout.originX, y, layout.width, 1);
        }
      }
      // 1-device-pixel grid lines on emulator pixel boundaries.
      const gridAlpha = 0.17 * detail;
      octx.fillStyle = `rgba(0,0,0,${gridAlpha.toFixed(3)})`;
      for (let c = 1; c < PIXEL_W; c++) {
        const x = layout.originX + c * s - 1;
        if (x >= 0 && x < cw) octx.fillRect(x, layout.originY, 1, layout.height);
      }
      for (let r = 1; r < PIXEL_H; r++) {
        const y = layout.originY + r * s - 1;
        if (y >= 0 && y < ch) octx.fillRect(layout.originX, y, layout.width, 1);
      }
    }
    fallback.overlayKey = layoutKey(grid);
  }

  function initFallback() {
    let c2d = null;
    try {
      c2d = canvas.getContext('2d', { alpha: false });
    } catch (_) {
      c2d = null;
    }
    if (!c2d) {
      try {
        c2d = canvas.getContext('2d');
      } catch (_) {
        c2d = null;
      }
    }
    if (!c2d) return false;
    ctx2d = c2d;

    let off = null;
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      try { off = document.createElement('canvas'); } catch (_) { off = null; }
    }
    if (!off && typeof OffscreenCanvas === 'function') {
      try { off = new OffscreenCanvas(PIXEL_W, PIXEL_H); } catch (_) { off = null; }
    }
    if (!off) return false;
    off.width = PIXEL_W;
    off.height = PIXEL_H;
    let offCtx = null;
    try { offCtx = off.getContext('2d'); } catch (_) { offCtx = null; }
    if (!offCtx) return false;

    let overlay = null;
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      try { overlay = document.createElement('canvas'); } catch (_) { overlay = null; }
    }
    if (!overlay && typeof OffscreenCanvas === 'function') {
      try { overlay = new OffscreenCanvas(1, 1); } catch (_) { overlay = null; }
    }

    fallback = {
      off,
      offCtx,
      imgData: offCtx.createImageData(PIXEL_W, PIXEL_H),
      overlay,
      overlayKey: '',
    };
    return true;
  }

  function draw2D(rgba, grid) {
    if (!ctx2d || !fallback) return;
    try {
      const cw = canvas.width;
      const ch = canvas.height;

      const bytes = toByteView(rgba);
      if (bytes) {
        fallback.imgData.data.set(bytes);
        fallback.offCtx.putImageData(fallback.imgData, 0, 0);
      }

      ctx2d.imageSmoothingEnabled = false;
      ctx2d.fillStyle = BACKDROP_RGB;
      ctx2d.fillRect(0, 0, cw, ch);
      ctx2d.drawImage(fallback.off, 0, 0, PIXEL_W, PIXEL_H,
                      layout.originX, layout.originY, layout.width, layout.height);

      if (grid && fallback.overlay) {
        const key = layoutKey(grid);
        if (key !== fallback.overlayKey) buildOverlay(grid);
        if (fallback.overlayKey === key) {
          ctx2d.drawImage(fallback.overlay, 0, 0);
        }
      }
    } catch (_) {
      /* never throw into the caller's frame loop */
    }
  }

  // --- lifecycle -------------------------------------------------------
  function onContextLost(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    glLost = true;
  }

  function onContextRestored() {
    if (destroyed || !gl) return;
    glLost = false;
    if (res) freeGLResources(res);
    res = null;
    try {
      res = buildGLResources();
    } catch (_) {
      res = null;
    }
    if (res) {
      // The rebuilt texture is empty; repaint the last frame immediately.
      draw(lastFrame, lastGrid);
      return;
    }
    // Resource rebuild failed after restore: the GL path is unusable. Release
    // the context, move to Canvas2D on a fresh node, then repaint.
    const oldGL = gl;
    gl = null;
    if (replaceCanvasForFallback(oldGL)) {
      try {
        initFallback();
      } catch (_) {
        ctx2d = null;
        fallback = null;
      }
      syncSize();
      draw(lastFrame, lastGrid);
    }
  }

  function onDprChange() {
    watchDpr();
    syncSize();
  }

  function watchDpr() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    if (dprQuery) {
      const old = dprQuery;
      dprQuery = null;
      try {
        if (typeof old.removeEventListener === 'function') old.removeEventListener('change', onDprChange);
        else if (typeof old.removeListener === 'function') old.removeListener(onDprChange);
      } catch (_) { /* ignore */ }
    }
    let mq = null;
    try {
      const dpr = window.devicePixelRatio || 1;
      mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    } catch (_) {
      mq = null;
    }
    if (!mq) return;
    dprQuery = mq;
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onDprChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onDprChange);
  }

  // Ask the compositor not to smooth any CSS scaling of the canvas.
  if (canvas.style) {
    prevImageRendering = canvas.style.imageRendering || '';
    if (prevImageRendering !== 'pixelated') {
      canvas.style.imageRendering = 'pixelated';
      styleTouched = true;
    }
  }

  syncSize();

  // WebGL2 first. Once a WebGL context exists the canvas cannot hand out a 2d
  // context, so shader failure falls back to a plain WebGL blit instead.
  try {
    gl = canvas.getContext('webgl2', {
      alpha: false,
      depth: false,
      stencil: false,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
  } catch (_) {
    gl = null;
  }

  if (gl) {
    webglContextCreated = true;
    try {
      res = buildGLResources();
    } catch (_) {
      res = null;
    }
    if (res) {
      try {
        glLost = typeof gl.isContextLost === 'function' ? gl.isContextLost() : false;
      } catch (_) {
        glLost = false;
      }
      if (typeof canvas.addEventListener === 'function') {
        canvas.addEventListener('webglcontextlost', onContextLost, false);
        canvas.addEventListener('webglcontextrestored', onContextRestored, false);
      }
    } else {
      deadGL = gl;
      gl = null;
    }
  }

  if (!gl) {
    // If webgl2 was obtained above, this node is locked to WebGL and can never
    // return a 2d context; swap in a fresh element before initFallback().
    if (webglContextCreated) {
      try { replaceCanvasForFallback(deadGL); } catch (_) { /* ignore */ }
      deadGL = null;
    }
    try {
      initFallback();
      syncSize();
    } catch (_) {
      ctx2d = null;
      fallback = null;
    }
  }

  if (typeof ResizeObserver === 'function') {
    try {
      resizeObserver = new ResizeObserver(() => syncSize());
      resizeObserver.observe(canvas);
    } catch (_) {
      resizeObserver = null;
    }
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    try { window.addEventListener('resize', syncSize); } catch (_) { /* ignore */ }
  }
  watchDpr();

  function draw(rgba, grid) {
    if (destroyed) return;
    const on = !!grid;
    lastGrid = on;
    if (gl) drawGL(rgba, on);
    else if (ctx2d) draw2D(rgba, on);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;

    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch (_) { /* ignore */ }
      resizeObserver = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      try { window.removeEventListener('resize', syncSize); } catch (_) { /* ignore */ }
    }
    if (dprQuery) {
      try {
        if (typeof dprQuery.removeEventListener === 'function') dprQuery.removeEventListener('change', onDprChange);
        else if (typeof dprQuery.removeListener === 'function') dprQuery.removeListener(onDprChange);
      } catch (_) { /* ignore */ }
      dprQuery = null;
    }
    if (gl && typeof canvas.removeEventListener === 'function') {
      try {
        canvas.removeEventListener('webglcontextlost', onContextLost, false);
        canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
      } catch (_) { /* ignore */ }
    }

    if (res) freeGLResources(res);
    res = null;
    gl = null;

    if (fallback) {
      try {
        fallback.off.width = 0;
        fallback.off.height = 0;
        if (fallback.overlay) {
          fallback.overlay.width = 0;
          fallback.overlay.height = 0;
        }
      } catch (_) { /* ignore */ }
      fallback = null;
    }
    ctx2d = null;
    viewBuf = null;
    viewOut = null;
    lastFrame = null;
    deadGL = null;

    if (styleTouched && canvas.style && canvas.style.imageRendering === 'pixelated') {
      canvas.style.imageRendering = prevImageRendering;
    }
  }

  return { draw, destroy, getCanvas: () => canvas };
}

export default createDisplay;
