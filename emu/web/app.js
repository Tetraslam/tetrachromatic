/* =========================================================================================
   TetraChromatic web studio — single-module application.
   Built for the ModRetro Chromatic (Codex Edition) showcase. Vanilla ES2022, no dependencies.
   Composition:
     app.js = shader/audio peer imports + ABI wrapper + runtime + debugger + controls + rom + timeline + glue
   ========================================================================================= */
import { createDisplay } from './shader.js';
import { createAudio } from './audio-worklet.js';

/* ---- abi.js — wasm loader + gb ABI wrapper ---- */
const { ABI_VERSION, createCore } = (() => {
/**
 * abi.js — single WebAssembly loader + Game Boy ABI wrapper for the chromatic web studio.
 *
 * Vanilla ES2022 module, no dependencies. Everything the UI needs to drive the wasm core
 * goes through createCore().
 *
 * ---------------------------------------------------------------------------------------------
 * WIRE ABI (gb_wasm, abi version 1). Authoritative form: every slice argument is passed as
 * (ptr, len_elements) in wasm linear memory. `machine` = statePtr, 1, romPtr, romLen.
 *
 *   gb_abi_version() -> u32 (must be 1)
 *   gb_state_size() -> u32 bytes
 *   gb_init(machine, model=255) -> 0 ok / negative error
 *   gb_step_frame(machine, buttons, color, muteMask, fb[u32 23040], audio[i16 4096]) -> i16 elements (even, <=4096) / negative
 *   gb_step_instruction(machine, buttons, color, fb[u32 23040], audio[i16 4096]) -> i16 elements / negative
 *   gb_get_regs(state, 1, out[u32 20], 20) -> >=0
 *   gb_debug_vram(state, 1, bank, color, out[u32 24576], 24576) -> >=0
 *   gb_debug_tilemap(state, 1, mapSel, color, out[u32 65536], 65536) -> >=0
 *   gb_debug_oam(state, 1, out[u8 160], 160) -> >=0
 *   gb_debug_palettes(state, 1, color, out[u32 64], 64) -> >=0
 *   gb_debug_disasm_at(machine, addr, out[u8 128], 128) -> instr length 1..3 (NUL-terminated text incl opcode hex)
 *   gb_peek(machine, addr) -> byte
 *   gb_sram_export(state, 1, out[u8 131072], 131072) -> actual bytes written
 *   gb_sram_import(state, 1, ptr, len) -> >=0
 *
 * buttons bits: 0 right, 1 left, 2 up, 3 down, 4 A, 5 B, 6 select, 7 start
 * color: 0 raw RGB555, 1 UVC, 2 LCD, 3 DMG
 * framebuffer: u32[23040] = RGBA bytes little-endian, alpha 255 (160 × 144)
 * audio: i16[4096] interleaved stereo (L,R,L,R,...). stepFrame()/stepInstruction() return the
 *        number of i16 ELEMENTS written (even, <= 4096); stereo frames = n / 2.
 *
 * IMPORTANT for audioSamples(): pass the value returned by stepFrame() DIRECTLY — it is an i16
 * element count, not a frame count. audioSamples(undefined) defaults to the last step's count.
 * audioFrames(k) is the frames-flavoured helper (returns 2*k i16).
 * ---------------------------------------------------------------------------------------------
 */

const ABI_VERSION = 1;
const MODEL_AUTO = 255;

const BUTTONS = Object.freeze({
  RIGHT: 1, LEFT: 2, UP: 4, DOWN: 8, A: 16, B: 32, SELECT: 64, START: 128,
});

const COLORS = Object.freeze({ RAW: 0, UVC: 1, LCD: 2, DMG: 3 });
const COLOR_NAMES = Object.freeze(['raw', 'uvc', 'lcd', 'dmg']);

const REG_NAMES = Object.freeze([
  'AF', 'BC', 'DE', 'HL', 'SP', 'PC', 'IME', 'halted', 'doubleSpeed', 'LY',
  'mode', 'LCDC', 'STAT', 'IF', 'IE', 'frameCount', 'mCycles', 'mbcType', 'romBank', 'ramBank',
]);

const SIZES = Object.freeze({
  FB_PIXELS: 23040,
  FB_BYTES: 23040 * 4,
  AUDIO_I16: 4096,
  AUDIO_BYTES: 4096 * 2,
  REGS: 20,
  VRAM: 128 * 192,
  TILEMAP: 256 * 256,
  OAM: 160,
  PALETTES: 64,
  DISASM: 128,
  SRAM: 131072,
  ROM_CAPACITY: 8 * 1024 * 1024,
  SCRATCH_BYTES: 65536 * 4, // covers tilemap (256*256*4), vram, sram, regs, oam, palettes, disasm
  STATE_SLICE: 1,
});

/** Expected wasm function arity for the slice (ptr,len) calling convention. */
const SLICE_ARITY = Object.freeze({
  gb_abi_version: 0,
  gb_state_size: 0,
  gb_init: 5,
  gb_step_frame: 11,
  gb_step_instruction: 10,
  gb_get_regs: 4,
  gb_debug_vram: 6,
  gb_debug_tilemap: 6,
  gb_debug_oam: 4,
  gb_debug_palettes: 5,
  gb_debug_disasm_at: 7,
  gb_peek: 5,
  gb_sram_export: 4,
  gb_sram_import: 4,
});

function makeError(code, message, extra) {
  const err = new Error(message);
  err.name = 'ChromaticAbiError';
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function hex(n) {
  return '0x' + (Number(n) >>> 0).toString(16);
}

function toBytes(data, what = 'data') {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError(`${what}: expected Uint8Array / ArrayBuffer / typed array, got ${typeof data}`);
}

function checkColor(color) {
  let c = color === undefined ? COLORS.UVC : color;
  if (typeof c === 'string') {
    const i = COLOR_NAMES.indexOf(c.toLowerCase());
    if (i < 0) throw new RangeError(`color must be 0..3 (0 raw, 1 uvc, 2 lcd, 3 dmg) or a name, got ${JSON.stringify(color)}`);
    c = i;
  }
  if (!Number.isInteger(c) || c < 0 || c > 3) {
    throw new RangeError(`color must be 0..3 (0 raw, 1 uvc, 2 lcd, 3 dmg), got ${String(color)}`);
  }
  return c;
}

function checkInt(v, name, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v)) {
    throw new TypeError(`${name} must be an integer, got ${String(v)}`);
  }
  if (v < min || v > max) throw new RangeError(`${name} must be in ${min}..${max}, got ${v}`);
  return v;
}

function decodeLatin1(u8, start, end) {
  let s = '';
  for (let i = start; i < end; i++) s += String.fromCharCode(u8[i]);
  return s;
}

// The shipped Blood module has no host imports. Fail closed on an ABI mismatch.
async function createCore({ wasmUrl = './chromatic.wasm', model = MODEL_AUTO } = {}) {
  const loadedUrl = new URL(wasmUrl, import.meta.url).href;
  const response = await fetch(loadedUrl);
  if (!response.ok) throw makeError('WASM_LOAD_FAILED', `Could not load ${loadedUrl}: HTTP ${response.status}`);
  const wasmBytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const ex = instance.exports;
  ex.__wasm_call_ctors?.();
  for (const [name, count] of Object.entries(SLICE_ARITY)) {
    if (typeof ex[name] !== 'function' || ex[name].length !== count) {
      throw makeError('WASM_ABI_MISMATCH', `Expected ${name} with ${count} arguments`);
    }
  }
  const abiVersion = ex.gb_abi_version();
  if (abiVersion !== ABI_VERSION) throw makeError('WASM_ABI_VERSION', `Unsupported ABI ${abiVersion}`);
  const memory = ex.memory;
  const stateSize = ex.gb_state_size();
  const allocations = { state: stateSize, rom: SIZES.ROM_CAPACITY, fb: SIZES.FB_BYTES,
    audio: SIZES.AUDIO_BYTES, scratch: SIZES.SCRATCH_BYTES };
  const ptr = {};
  for (const [key, size] of Object.entries(allocations)) {
    ptr[key] = ex.blood_alloc(size, 16) >>> 0;
    if (!ptr[key] || ptr[key] + size > memory.buffer.byteLength) {
      throw makeError('WASM_OOM', `Failed to reserve ${size} bytes for ${key}`);
    }
  }

  // Internal mutable state.
  const st = {
    alive: true,
    destroyed: false,
    loaded: false,
    romName: '',
    romLen: 0,
    romPtr: ptr.rom,
    romCopyPtr: null,
    lastSamples: 0,
    stepCount: 0,
    instructionSteps: 0,
  };

  // Clean the arena regions we own (fb/audio/state/scratch) so pre-load reads are sane.
  new Uint8Array(memory.buffer, ptr.state, stateSize).fill(0);
  new Uint8Array(memory.buffer, ptr.fb, SIZES.FB_BYTES).fill(0);
  new Uint8Array(memory.buffer, ptr.audio, SIZES.AUDIO_BYTES).fill(0);
  new Uint8Array(memory.buffer, ptr.scratch, SIZES.SCRATCH_BYTES).fill(0);

  const DESTROYED = () => makeError('CORE_DESTROYED', 'wasm core has been destroyed; create a new core with createCore()');
  const NOT_LOADED = (op) => makeError('NO_ROM', `cannot ${op}: no ROM loaded yet (call core.loadRom(bytes, name) first)`);
  const runtimeError = (op, rc) => makeError('CORE_RUNTIME', `${op} failed with code ${rc}`, { op, code: rc });

  function assertAlive(op) {
    if (!st.alive) throw DESTROYED();
  }
  function assertReady(op) {
    assertAlive(op);
    if (!st.loaded) throw NOT_LOADED(op);
  }

  function loadRom(data, name) {
    assertAlive('loadRom');
    const bytes = toBytes(data, 'rom');
    if (bytes.length === 0) throw new RangeError('loadRom: rom is empty');
    if (bytes.length > SIZES.ROM_CAPACITY) throw new RangeError(`loadRom: rom too large (${bytes.length} bytes)`);
    if (model !== MODEL_AUTO && (!Number.isInteger(model) || model < 0 || model > 255)) {
      throw new RangeError(`model must be 0..255, got ${model}`);
    }
    const label = name === undefined || name === null ? `rom-${bytes.length}` : String(name);

    // This call invalidates any previously loaded cartridge immediately, even if gb_init
    // later rejects or traps: the state below is about to be overwritten.
    st.loaded = false;
    st.romName = '';
    st.romLen = 0;
    st.lastSamples = 0;
    st.stepCount = 0;
    st.instructionSteps = 0;

    new Uint8Array(memory.buffer, st.romPtr, bytes.length).set(bytes);
    // Reset state/fb/audio before handing control to the core.
    new Uint8Array(memory.buffer, ptr.state, stateSize).fill(0);
    new Uint8Array(memory.buffer, ptr.fb, SIZES.FB_BYTES).fill(0);
    new Uint8Array(memory.buffer, ptr.audio, SIZES.AUDIO_BYTES).fill(0);
    let rc;
    try {
      rc = ex.gb_init(ptr.state, 1, st.romPtr, bytes.length, model) | 0;
    } catch (e) {
      // Trap: leave no half-initialised state behind; the core stays unloaded.
      new Uint8Array(memory.buffer, ptr.state, stateSize).fill(0);
      st.loaded = false;
      throw makeError('WASM_TRAP', `gb_init trapped: ${(e && e.message) || e}`, { cause: e });
    }
    if (rc !== 0) {
      // Rejected cartridge: clear partial init and never leave a stale rom identity/loaded flag.
      new Uint8Array(memory.buffer, ptr.state, stateSize).fill(0);
      st.loaded = false;
      return { ok: false, code: rc, name: label, len: bytes.length, error: `gb_init returned ${rc}` };
    }
    st.romName = label;
    st.romLen = bytes.length;
    st.loaded = true;
    return { ok: true, code: 0, name: st.romName, len: st.romLen };
  }

  function stepFrame(buttons = 0, color = COLORS.UVC, muteMask = 0) {
    assertReady('stepFrame');
    const c = checkColor(color);
    const b = (Number(buttons) || 0) & 0xff;
    const m = (Number(muteMask) || 0) >>> 0;
    let n;
    try {
      n = ex.gb_step_frame(ptr.state, 1, st.romPtr, st.romLen, b, c, m, ptr.fb, SIZES.FB_PIXELS, ptr.audio, SIZES.AUDIO_I16) | 0;
    } catch (e) {
      throw makeError('WASM_TRAP', `gb_step_frame trapped: ${(e && e.message) || e}`, { cause: e, op: 'gb_step_frame' });
    }
    if (n < 0) throw runtimeError('gb_step_frame', n);
    if (n > SIZES.AUDIO_I16) {
      throw makeError('CORE_RUNTIME', `gb_step_frame returned sample count ${n} > audio buffer capacity ${SIZES.AUDIO_I16}`, { op: 'gb_step_frame', code: n });
    }
    st.lastSamples = n;
    st.stepCount++;
    return n;
  }

  function stepInstruction(buttons = 0, color = COLORS.UVC) {
    assertReady('stepInstruction');
    if (typeof ex.gb_step_instruction !== 'function') {
      throw makeError('WASM_UNSUPPORTED', 'gb_step_instruction is not exported by this wasm module');
    }
    const c = checkColor(color);
    const b = (Number(buttons) || 0) & 0xff;
    let n;
    try {
      n = ex.gb_step_instruction(ptr.state, 1, st.romPtr, st.romLen, b, c, ptr.fb, SIZES.FB_PIXELS, ptr.audio, SIZES.AUDIO_I16) | 0;
    } catch (e) {
      throw makeError('WASM_TRAP', `gb_step_instruction trapped: ${(e && e.message) || e}`, { cause: e, op: 'gb_step_instruction' });
    }
    if (n < 0) throw runtimeError('gb_step_instruction', n);
    if (n > SIZES.AUDIO_I16) {
      throw makeError('CORE_RUNTIME', `gb_step_instruction returned sample count ${n} > audio buffer capacity ${SIZES.AUDIO_I16}`, { op: 'gb_step_instruction', code: n });
    }
    st.lastSamples = n;
    st.instructionSteps++;
    return n;
  }

  function getRegs() {
    assertAlive('getRegs');
    let rc;
    try {
      rc = ex.gb_get_regs(ptr.state, 1, ptr.scratch, SIZES.REGS) | 0;
    } catch (e) {
      throw makeError('WASM_TRAP', `gb_get_regs trapped: ${(e && e.message) || e}`, { cause: e, op: 'gb_get_regs' });
    }
    if (rc < 0) throw runtimeError('gb_get_regs', rc);
    return new Uint32Array(memory.buffer, ptr.scratch, SIZES.REGS).slice();
  }

  function regsObject() {
    let raw;
    try { raw = getRegs(); } catch (err) { return null; }
    const out = {};
    for (let i = 0; i < SIZES.REGS; i++) out[REG_NAMES[i]] = raw[i];
    out.raw = raw;
    return out;
  }

  function debugVram(bank = 0, color = COLORS.UVC) {
    assertAlive('debugVram');
    if (bank !== 0 && bank !== 1) throw new RangeError(`debugVram: bank must be 0 or 1, got ${String(bank)}`);
    const c = checkColor(color);
    const rc = ex.gb_debug_vram(ptr.state, 1, bank, c, ptr.scratch, SIZES.VRAM) | 0;
    if (rc < 0) throw runtimeError('gb_debug_vram', rc);
    return new Uint32Array(memory.buffer, ptr.scratch, SIZES.VRAM).slice();
  }

  function debugTilemap(sel = 0, color = COLORS.UVC) {
    assertAlive('debugTilemap');
    if (sel !== 0 && sel !== 1) throw new RangeError(`debugTilemap: mapSel must be 0 or 1, got ${String(sel)}`);
    const c = checkColor(color);
    const rc = ex.gb_debug_tilemap(ptr.state, 1, sel, c, ptr.scratch, SIZES.TILEMAP) | 0;
    if (rc < 0) throw runtimeError('gb_debug_tilemap', rc);
    return new Uint32Array(memory.buffer, ptr.scratch, SIZES.TILEMAP).slice();
  }

  function debugOam() {
    assertAlive('debugOam');
    const rc = ex.gb_debug_oam(ptr.state, 1, ptr.scratch, SIZES.OAM) | 0;
    if (rc < 0) throw runtimeError('gb_debug_oam', rc);
    return new Uint8Array(memory.buffer, ptr.scratch, SIZES.OAM).slice();
  }

  function debugPalettes(color = COLORS.UVC) {
    assertAlive('debugPalettes');
    const c = checkColor(color);
    const rc = ex.gb_debug_palettes(ptr.state, 1, c, ptr.scratch, SIZES.PALETTES) | 0;
    if (rc < 0) throw runtimeError('gb_debug_palettes', rc);
    return new Uint32Array(memory.buffer, ptr.scratch, SIZES.PALETTES).slice();
  }

  function disasm(addr) {
    assertAlive('disasm');
    const a = Number(addr) >>> 0;
    if (!st.loaded) throw NOT_LOADED('disasm');
    const rc = ex.gb_debug_disasm_at(ptr.state, 1, st.romPtr, st.romLen, a, ptr.scratch, SIZES.DISASM) | 0;
    if (rc <= 0) throw runtimeError(`gb_debug_disasm_at(${hex(a)})`, rc);
    const u8 = new Uint8Array(memory.buffer, ptr.scratch, SIZES.DISASM);
    let end = 0;
    while (end < SIZES.DISASM && u8[end] !== 0) end++;
    const text = decodeLatin1(u8, 0, end).trimEnd();
    return { len: rc, text, addr: a };
  }

  function peek(addr) {
    assertAlive('peek');
    if (!st.loaded) throw NOT_LOADED('peek');
    const a = Number(addr) >>> 0;
    const v = ex.gb_peek(ptr.state, 1, st.romPtr, st.romLen, a) | 0;
    if (v < 0) throw runtimeError(`gb_peek(${hex(a)})`, v);
    return v & 0xff;
  }

  function sramExport() {
    assertAlive('sramExport');
    if (!st.loaded) throw NOT_LOADED('sramExport');
    const rc = ex.gb_sram_export(ptr.state, 1, ptr.scratch, SIZES.SRAM) | 0;
    if (rc < 0) throw runtimeError('gb_sram_export', rc);
    if (rc > SIZES.SRAM) throw makeError('CORE_RUNTIME', `gb_sram_export reported ${rc} bytes > capacity ${SIZES.SRAM}`, { op: 'gb_sram_export', code: rc });
    return new Uint8Array(memory.buffer, ptr.scratch, rc).slice();
  }

  function sramImport(data) {
    assertAlive('sramImport');
    if (!st.loaded) throw NOT_LOADED('sramImport');
    const bytes = toBytes(data, 'sram');
    if (bytes.length > SIZES.SRAM) throw new RangeError(`sramImport: ${bytes.length} bytes exceeds ${SIZES.SRAM}-byte capacity`);
    new Uint8Array(memory.buffer, ptr.scratch, bytes.length).set(bytes);
    const rc = ex.gb_sram_import(ptr.state, 1, ptr.scratch, bytes.length) | 0;
    if (rc < 0) throw runtimeError('gb_sram_import', rc);
    return rc;
  }

  /** Zero-copy Uint8Array view of the RGBA framebuffer (23040*4 bytes). Fresh view each call. */
  function framebuffer() {
    assertAlive('framebuffer');
    return new Uint8Array(memory.buffer, ptr.fb, SIZES.FB_BYTES);
  }

  /** Zero-copy Uint32Array view of the framebuffer (23040 pixels, little-endian 0xAABBGGRR). */
  function framebufferU32() {
    assertAlive('framebufferU32');
    return new Uint32Array(memory.buffer, ptr.fb, SIZES.FB_PIXELS);
  }

  /**
   * Int16Array view of the interleaved stereo audio buffer.
   * `sampleCount` is the i16 ELEMENT count as returned by stepFrame()/stepInstruction()
   * (defaults to the last step's count). Length = sampleCount i16 = sampleCount/2 stereo frames.
   * Zero-copy view; any region beyond the last step's count is zero-filled so a larger request
   * never exposes a previous frame's tail.
   */
  function audioSamples(sampleCount) {
    assertAlive('audioSamples');
    const n = sampleCount === undefined || sampleCount === null ? st.lastSamples : sampleCount;
    checkInt(n, 'sampleCount (i16 elements)', 0, SIZES.AUDIO_I16);
    const view = new Int16Array(memory.buffer, ptr.audio, n);
    if (n > st.lastSamples) view.fill(0, st.lastSamples);
    return view;
  }

  /** Frames-flavoured helper: returns 2*frames i16 elements. */
  function audioFrames(frames) {
    assertAlive('audioFrames');
    checkInt(frames, 'frames', 0, SIZES.AUDIO_I16 / 2);
    return new Int16Array(memory.buffer, ptr.audio, frames * 2);
  }

  /** View of the audio produced by the most recent step (length = last returned sample count). */
  function lastAudio() {
    assertAlive('lastAudio');
    return new Int16Array(memory.buffer, ptr.audio, st.lastSamples);
  }

  /**
   * Zero-copy, WRITABLE view of the live state bytes (fresh view object each call, aliases wasm
   * memory). Writes into it mutate the emulator state directly, so
   *   core.stateBytes().set(snapshot)
   * is a valid restore path; core.restoreState(snapshot) does the same with validation.
   * The view is valid until wasm memory grows (only possible on loadRom of a ROM > 4 MiB);
   * re-fetch after any loadRom.
   */
  function stateBytes() {
    assertAlive('stateBytes');
    return new Uint8Array(memory.buffer, ptr.state, stateSize);
  }

  /** Alias of stateBytes() (zero-copy live view). */
  function stateView() {
    assertAlive('stateView');
    return new Uint8Array(memory.buffer, ptr.state, stateSize);
  }

  /** Detached copy of the live state bytes (safe to keep across steps). */
  function stateSnapshot() {
    assertAlive('stateSnapshot');
    return new Uint8Array(memory.buffer, ptr.state, stateSize).slice();
  }

  /** Restore a state snapshot produced by stateBytes(). */
  function restoreState(data) {
    assertAlive('restoreState');
    const bytes = toBytes(data, 'state');
    if (bytes.length !== stateSize) {
      throw new RangeError(`restoreState: expected ${stateSize} bytes, got ${bytes.length}`);
    }
    new Uint8Array(memory.buffer, ptr.state, stateSize).set(bytes);
    return true;
  }

  /** Copy of the loaded ROM bytes (empty Uint8Array when no ROM loaded). */
  function romBytes() {
    assertAlive('romBytes');
    if (!st.romLen) return new Uint8Array(0);
    return new Uint8Array(memory.buffer, st.romPtr, st.romLen).slice();
  }

  function diagnostics() {
    return { abiVersion, stateSize, wasmUrl: loadedUrl, wasmBytes: wasmBytes.byteLength,
      memoryBytes: memory.buffer.byteLength, romBytes: st.romLen, loaded: st.loaded };
  }

  function destroy() {
    if (!st.alive) return;
    st.alive = st.loaded = false;
    for (const [key, size] of Object.entries(allocations)) ex.blood_free(ptr[key], size);
  }

  const core = {
    wasmUrl: loadedUrl,
    ex,
    memory,
    abiVersion,
    stateSize,
    statePtr: ptr.state,
    get romName() { return st.romName; },
    get romLen() { return st.romLen; },
    get romPtr() { return st.romPtr; },
    get loaded() { return st.loaded; },
    get alive() { return st.alive; },
    get lastSamples() { return st.lastSamples; },
    loadRom,
    stepFrame,
    stepInstruction,
    getRegs,
    regsObject,
    debugVram,
    debugTilemap,
    debugOam,
    debugPalettes,
    disasm,
    peek,
    sramExport,
    sramImport,
    framebuffer,
    framebufferU32,
    audioSamples,
    audioFrames,
    lastAudio,
    stateBytes,
    stateView,
    stateSnapshot,
    restoreState,
    romBytes,
    diagnostics,
    destroy,
  };
  return core;
}
return { ABI_VERSION, createCore };
})();

/* ---- runtime.js — frame-accurate rewind timeline + breakpoints/watchpoints ---- */
const { Runtime } = (() => {
// runtime.js — emulator runtime, frame-accurate rewind timeline, breakpoints & watchpoints.
//
// Vanilla ES2022 module. No DOM, no imports, no globals touched at load time.
// The only optional host APIs consulted at call time are globalThis.requestAnimationFrame /
// cancelAnimationFrame (the frame loop simply does not self-schedule when they are absent, so
// stepFrame/stepInstruction/scrub/runUntil all work synchronously in Node and headless tests).
//
// ---------------------------------------------------------------------------------------------
// CORE CONTRACT (given):
//   core.stateSize            number of bytes of emulator state
//   core.stateBytes()         Uint8Array view of stateSize bytes (may be a fresh view per call)
//   core.statePtr (fallback)  only used when stateBytes() is absent, with core.ex.memory
//   core.loadRom(u8, name)    0/true/undefined on success, negative/false/{ok:false} on failure
//   core.stepFrame(buttons, color, muteMask) -> sample count n (i16 elements, even; <=0 none)
//   core.stepInstruction(buttons, color)     -> sample count n
//   core.getRegs()            Uint32Array(20): [5]=PC, [15]=frameCount, [16]=mCycles ...
//   core.peek(addr)           byte at CPU address (ROM/RAM/IO)
//   core.framebuffer()        Uint8Array(92160) RGBA view into wasm memory (alpha 255)
//   core.audioSamples(n)      Int16Array view of interleaved stereo i16 for the last step
//
// Note on audioSamples(n): the count returned by stepFrame/stepInstruction is a count of i16
// *elements*, while the host abi may return a view of length 2n (or n). _pullAudio() therefore
// trusts the returned view, except that if the view is longer than n and n looks like an element
// count (a Game Boy frame is ~1476 i16 elements, never >1024 stereo frames), it is clamped to n.
// The audio view handed to 'frame' handlers aliases wasm memory: it is valid only during the
// synchronous handler (the next step overwrites it); the handler must copy it if it retains it.
//
// EVENTS (runtime.on(type, cb) -> unsubscribe; runtime.off(type[, cb]); constructor onEvent):
//   'frame'   { fb, audio, info, isInstruction }   fb = RGBA view of the stored snapshot (stable);
//                                                   audio = Int16Array view valid during handler.
//   'rewind'  { fb, info, index, frame }           cursor moved by scrub/stepBack/stepForward/
//                                                   rewind tick/setColor replay.
//   'state'   { state }                            state changed, or color/grid/muteMask/volume/
//                                                   buttons/breakpoints/watchpoints changed.
//   'pause'   { reason, ...extra }                 reason: 'user'|'step'|'scrub'|'rewind'|'load'|
//                                                   'breakpoint' {addr}|'watchpoint' {addr,from,to}|
//                                                   'error' {error} (core trap).
//   'rom'     { name, ok } / { name, ok:false, error }
//   'debug'   (no payload; debugger pulls from core) — forced after steps/restores, throttled ~12Hz
//             while running/paused inside the rAF loop and on scrub drags.
//
// TIMELINE MODEL:
//   Entries are frame-boundary snapshots { frameNo, state, buttons, hasStep } in a fixed-capacity
//   ring of state-only slots (185 KB each; the 92 KB framebuffer is NOT stored per slot). One
//   shared _currentFb holds the displayed pixels, and a slot's pixels are rebuilt bit-exactly by
//   replaying one core.stepFrame(prevState, slot.buttons, color) on restore (or served from a
//   bounded 36-entry keyframe thumbnail cache). _beforeHeadState keeps the state preceding the
//   evicted oldest slot so logical index 0 stays replayable after the ring wraps.
//   Logical index 0..count-1; physical slot = (head + index) % capacity. cursor is the displayed
//   snapshot; cursor === count-1 is "live". Appending while rewound truncates the future branch
//   first; appending while full & live drops the oldest entry by advancing head (O(1)).
//   Invariant: whenever execution is not running the wasm state equals snapshot[cursor], so
//   play()/stepFrame()/stepInstruction()/runUntil() always continue from what is displayed.
//
// NOTE ON frameNo: frameNo is the timeline's display frame number (starts at 1 for the seed frame
// produced by loadRom). stepInstruction and runUntil replace the cursor snapshot without changing
// its frameNo, even though the core's internal frame counter may have advanced (runUntil executes
// up to 4 frames of instructions in one burst and is snapshotted as a single timeline entry).
// ---------------------------------------------------------------------------------------------

const FB_BYTES = 160 * 144 * 4; // 92160 RGBA bytes
const GB_DOTS_PER_FRAME = 70224;
const GB_CLOCK_HZ = 4194304;
const TARGET_HZ = GB_CLOCK_HZ / GB_DOTS_PER_FRAME; // 59.7275...
const FRAME_MS = 1000 / TARGET_HZ; // 16.7427 ms
const MAX_CATCHUP = 4; // max frames executed per rAF tick
const DEBUG_MS = 80; // ~12.5 Hz throttled debug while running/paused
const MAX_RUN_UNTIL_INSTR = 2_000_000;
const MAX_RUN_UNTIL_FRAMES = 4; // stop when the core frame counter advances by more than this
const EMPTY_I16 = new Int16Array(0);
const EMPTY_FB = new Uint8Array(FB_BYTES); // returned by getFb() only before any ROM is loaded
const DEFAULT_CAPACITY = 300; // 5 seconds at 59.7275 Hz
const MAX_CAPACITY = 4096; // hard ceiling so a bad option cannot allocate the heap away
const KEYFRAME_STRIDE = 10; // cache a thumbnail copy every N frames
const THUMB_LIMIT = 36; // bounded runtime thumbnail cache entries (~3.2 MiB)

const BUTTON_BITS = Object.freeze({
  right: 0, left: 1, up: 2, down: 3, a: 4, b: 5, select: 6, start: 7,
});

class Runtime {
  constructor(core, options = {}) {
    if (!core || typeof core !== 'object') throw new TypeError('Runtime requires a core object');
    this.core = core;

    const cap = Number.isFinite(options.capacity) ? Math.floor(options.capacity) : DEFAULT_CAPACITY;
    this.capacity = Math.max(1, Math.min(MAX_CAPACITY, cap));

    // --- public state ---
    this.state = 'idle'; // 'idle' | 'running' | 'paused' | 'rewinding' | 'empty' | 'error'
    this.hasRom = false;
    this.romName = '';
    this.buttons = 0; // bitmask, see BUTTON_BITS
    this.color = 1; // 0 raw, 1 UVC, 2 LCD, 3 DMG
    this.grid = false; // UI-only
    this.muteMask = 0; // bits 0..3 = CH1..CH4
    this.volume = 0.8; // 0..1 (stored for the app/audio module)
    this.breakpoints = new Set();
    this.watchpoints = new Map(); // addr -> { value, pauseOnHit, hits, changed }

    // --- timeline ring (state-only slots; see the section comment above) ---
    this._slots = new Array(this.capacity).fill(null);
    this._head = 0; // physical slot of logical index 0
    this._count = 0; // valid entries
    this._cursor = 0; // logical index of displayed snapshot
    this.stateSize = 0;
    this._rom = null; // private copy of the loaded ROM bytes
    this._currentFb = new Uint8Array(FB_BYTES); // currently displayed framebuffer (one copy)
    this._beforeHeadState = new Uint8Array(0); // state preceding logical slot 0 (after ring wrap)
    this._scratchState = new Uint8Array(0); // live-state save slot for non-destructive thumbnail replay
    this._thumbCache = new Map(); // frameNo -> Uint8Array(FB_BYTES); insertion order = LRU

    // --- event listeners ---
    this._listeners = new Map();
    this._onAny = null;
    if (typeof options.onEvent === 'function') this._onAny = options.onEvent;
    else if (options.onEvent && typeof options.onEvent === 'object') {
      for (const key of Object.keys(options.onEvent)) this.on(key, options.onEvent[key]);
    }

    // --- frame loop ---
    this._rafId = 0;
    this._loopWanted = false;
    this._destroyed = false;
    this._tickBound = (ts) => this._tick(ts);
    this._lastTs = undefined;
    this._acc = 0;
    this._lastDebug = 0;
    this._nowFn = typeof options.now === 'function' ? options.now : null;

    // --- debugger bookkeeping ---
    this._lastBpHitAddr = -1; // PC of the breakpoint we paused on (so play() steps past it once)
    this._bpReArmPc = -1; // PC at which the breakpoint check is suppressed for one step
    this._hit = { addr: 0, from: 0, to: 0 }; // reused watchpoint-hit record
  }

  // ===========================================================================================
  // Events
  // ===========================================================================================

  on(type, cb) {
    if (typeof cb !== 'function') return () => {};
    let set = this._listeners.get(type);
    if (!set) this._listeners.set(type, (set = new Set()));
    set.add(cb);
    return () => this.off(type, cb);
  }

  off(type, cb) {
    const set = this._listeners.get(type);
    if (!set) return;
    if (cb === undefined) this._listeners.delete(type);
    else set.delete(cb);
  }

  _emit(type, payload) {
    const set = this._listeners.get(type);
    if (set && set.size) {
      if (set.size === 1) {
        for (const cb of set) cb(payload, type);
      } else {
        // snapshot so handlers can unsubscribe (or subscribe) during dispatch
        for (const cb of Array.from(set)) cb(payload, type);
      }
    }
    if (this._onAny) {
      try { this._onAny(type, payload); } catch (e) { /* host callback error must not break the loop */ }
    }
  }

  // ===========================================================================================
  // Small helpers
  // ===========================================================================================

  _now() {
    if (this._nowFn) return this._nowFn();
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  }

  _emitDebug(force) {
    const now = this._now();
    if (!force && now - this._lastDebug < DEBUG_MS) return;
    this._lastDebug = now;
    this._emit('debug');
  }

  // A core trap: surface it as an error state instead of throwing out of the frame loop.
  _fail(error) {
    this._lastBpHitAddr = -1;
    this._bpReArmPc = -1;
    this._acc = 0;
    this._lastTs = undefined;
    this.state = 'error';
    this._emit('pause', { reason: 'error', error });
    this._emit('state', { state: this.state });
    this._emitDebug(true);
  }

  _clearBpResume() {
    this._bpReArmPc = -1;
    this._lastBpHitAddr = -1;
  }

  _readStateSize() {
    const c = this.core;
    try {
      if (typeof c.stateSize === 'number') return c.stateSize | 0;
      if (typeof c.stateSize === 'function') return c.stateSize() | 0;
      if (typeof c.gb_state_size === 'function') return c.gb_state_size() | 0;
    } catch (e) { /* ignore */ }
    return 0;
  }

  // Fresh view of the core's state bytes (re-fetched every time: wasm memory can grow and detach
  // old views; stateBytes() may also return a new view per call).
  _stateView() {
    const c = this.core;
    try {
      if (typeof c.stateBytes === 'function') {
        const v = c.stateBytes();
        if (v && v.length) return v;
      }
      const ex = c.ex || c.exports;
      if (ex && ex.memory && typeof c.statePtr === 'number' && this.stateSize > 0) {
        return new Uint8Array(ex.memory.buffer, c.statePtr, this.stateSize);
      }
    } catch (e) { /* fall through */ }
    return null;
  }

  _newSlot(stateSize) {
    return {
      state: new Uint8Array(stateSize),
      buttons: 0,
      hasStep: false, // true when state == stepFrame(prevSlot.state, buttons) and pixels replayable
      frameNo: 0,
      directFb: null, // exact pixels for non-replayable slots (boot frame, instruction-stepped)
    };
  }

  _slotAt(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this._count) return null;
    return this._slots[(this._head + index) % this.capacity];
  }

  _ensureBuffers() {
    const s = this.stateSize;
    if (!this._beforeHeadState || this._beforeHeadState.length !== s) this._beforeHeadState = new Uint8Array(s);
    else this._beforeHeadState.fill(0);
    if (!this._scratchState || this._scratchState.length !== s) this._scratchState = new Uint8Array(s);
    if (!this._currentFb || this._currentFb.length !== FB_BYTES) this._currentFb = new Uint8Array(FB_BYTES);
    else this._currentFb.fill(0);
    this._thumbCache.clear();
  }

  _loadStateFrom(src) {
    if (!src || !src.length) return;
    const sv = this._stateView();
    if (!sv) return;
    const n = Math.min(sv.length, src.length);
    if (n > 0) sv.set(src.length === n ? src : src.subarray(0, n));
  }

  _copyWasmFbInto(dest) {
    if (!dest) return false;
    try {
      const fb = this.core.framebuffer();
      if (!fb || !fb.length) return false;
      if (fb.length >= dest.length) dest.set(fb.subarray(0, dest.length));
      else dest.set(fb.subarray(0, fb.length));
      return true;
    } catch (e) { return false; }
  }

  _writeWasmFb(src) {
    if (!src) return;
    try {
      const fb = this.core.framebuffer();
      if (!fb || !fb.length) return;
      if (fb.length >= src.length) fb.set(src.subarray(0, fb.length));
      else fb.set(src.subarray(0, fb.length));
    } catch (e) { /* best-effort */ }
  }

  _putThumb(frameNo, bytes) {
    if (!Number.isFinite(frameNo) || !bytes) return;
    this._thumbCache.delete(frameNo);
    this._thumbCache.set(frameNo, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    while (this._thumbCache.size > THUMB_LIMIT) {
      const oldest = this._thumbCache.keys().next().value;
      this._thumbCache.delete(oldest);
    }
  }

  _cacheThumb(frameNo) {
    this._putThumb(frameNo, this._currentFb.slice());
  }

  _touchThumb(frameNo) {
    const hit = this._thumbCache.get(frameNo);
    if (!hit) return null;
    this._thumbCache.delete(frameNo);
    this._thumbCache.set(frameNo, hit);
    return hit;
  }

  _dropFutureThumbs(maxFrameNo) {
    if (!this._thumbCache.size) return;
    for (const k of Array.from(this._thumbCache.keys())) {
      if (k > maxFrameNo) this._thumbCache.delete(k);
    }
  }

  // Copy wasm state -> slot.state and wasm fb -> this._currentFb. Call right after a core step.
  _copyCoreInto(slot) {
    const sv = this._stateView();
    if (sv && slot && slot.state.length) {
      if (sv.length === slot.state.length) slot.state.set(sv);
      else slot.state.set(sv.subarray(0, Math.min(sv.length, slot.state.length)));
    }
    this._copyWasmFbInto(this._currentFb);
  }

  // Restore wasm state + displayed framebuffer for logical index (does NOT move _cursor).
  // Replayable slots rebuild pixels bit-exactly: load prevState, replay one stepFrame with the
  // buttons recorded for this slot and the current color -> wasm state == slot.state, fb exact.
  _restoreSlot(index) {
    const slot = this._slotAt(index);
    if (!slot) return;
    if (slot.hasStep && this.stateSize > 0) {
      const prev = index > 0
        ? (this._slots[(this._head + index - 1) % this.capacity] || {}).state
        : this._beforeHeadState;
      if (prev && prev.length === this.stateSize) {
        this._loadStateFrom(prev);
        let ok = true;
        try {
          this.core.stepFrame(slot.buttons, this.color, this.muteMask);
        } catch (e) { ok = false; }
        if (ok) {
          if (!this._copyWasmFbInto(this._currentFb)) {
            const cached = this._touchThumb(slot.frameNo);
            if (cached) this._currentFb.set(cached);
          }
          return;
        }
        // Trap: wasm state may be mid-step; load the exact saved state instead.
        this._loadStateFrom(slot.state);
        const cached = this._touchThumb(slot.frameNo);
        if (cached) this._currentFb.set(cached);
        return;
      }
    }
    // Non-replayable slot (boot frame / instruction-stepped): exact state + exact pixels.
    this._loadStateFrom(slot.state);
    if (slot.directFb) this._currentFb.set(slot.directFb);
    else {
      const cached = this._touchThumb(slot.frameNo);
      if (cached) this._currentFb.set(cached);
    }
  }

  // Append a snapshot of the current wasm state as a new timeline entry at cursor+1.
  // Truncates the future branch if rewound; evicts the oldest entry when the ring is full & live,
  // preserving its state in _beforeHeadState so the new head stays replayable.
  _writeSlotFromCore(frameNo, opts = {}) {
    const hasStep = opts.hasStep !== undefined ? !!opts.hasStep : true;
    const buttons = opts.buttons !== undefined ? ((Number(opts.buttons) | 0) & 0xff) : (this.buttons & 0xff);
    if (this._cursor < this._count - 1) {
      const cur = this._slotAt(this._cursor);
      const curFrameNo = cur ? cur.frameNo : frameNo;
      this._count = this._cursor + 1; // drop future branch
      this._dropFutureThumbs(curFrameNo);
    }
    let next;
    if (this._count === 0) {
      this._head = 0;
      next = 0;
    } else {
      next = this._cursor + 1;
      if (next >= this.capacity) {
        // Full and live: preserve logical slot 0's post-step state as prevState, then evict it.
        const evicted = this._slots[this._head];
        if (evicted && evicted.state && this._beforeHeadState && evicted.state.length === this._beforeHeadState.length) {
          this._beforeHeadState.set(evicted.state);
        }
        this._head = (this._head + 1) % this.capacity;
        this._count -= 1;
        next = this._count; // capacity - 1
      }
    }
    const phys = (this._head + next) % this.capacity;
    let slot = this._slots[phys];
    if (!slot || slot.state.length !== this.stateSize) {
      slot = this._slots[phys] = this._newSlot(this.stateSize);
    }
    slot.frameNo = frameNo;
    slot.buttons = buttons;
    slot.hasStep = hasStep;
    slot.directFb = null;
    this._copyCoreInto(slot); // state -> slot.state, fb -> _currentFb
    this._cursor = next;
    this._count = next + 1;
    this._thumbCache.delete(frameNo); // overwrite any stale branch entry for this frame number
    if (hasStep && (frameNo % KEYFRAME_STRIDE === 0 || frameNo <= 1)) this._cacheThumb(frameNo);
    return slot;
  }

  // The cursor snapshot was replaced by an exact mid-frame state (stepInstruction / runUntil):
  // it is no longer reproducible by one stepFrame replay, so keep exact pixels in directFb.
  _markSlotExact(slot) {
    if (!slot) return;
    slot.buttons = this.buttons & 0xff;
    slot.hasStep = false;
    this._copyCoreInto(slot); // slot.state + _currentFb from wasm
    if (!slot.directFb) slot.directFb = new Uint8Array(FB_BYTES);
    slot.directFb.set(this._currentFb);
    this._thumbCache.delete(slot.frameNo); // drop any stale keyframe pixels for this frameNo
  }

  _nextFrameNo() {
    if (this._count === 0) return 1;
    const cur = this._slots[(this._head + this._cursor) % this.capacity];
    return (cur ? cur.frameNo : 0) + 1;
  }

  _pullAudio(n) {
    if (!(n > 0) || typeof this.core.audioSamples !== 'function') return EMPTY_I16;
    try {
      const a = this.core.audioSamples(n);
      if (!a || !a.length) return EMPTY_I16;
      // A GB frame yields ~738 stereo frames (~1476 i16 elements), never >1024 stereo frames.
      // If the host returns a 2n view while n is already an i16 element count, clamp it.
      if (n >= 1024 && a.length > n && typeof a.subarray === 'function') return a.subarray(0, n);
      return typeof a.subarray === 'function' && (a.length & 1) ? a.subarray(0, a.length - 1) : a;
    } catch (e) {
      return EMPTY_I16;
    }
  }

  _makeInfo() {
    const count = this._count;
    const has = count > 0;
    const cursor = this._cursor;
    const cur = has ? this._slots[(this._head + cursor) % this.capacity] : null;
    const newest = has ? this._slots[(this._head + count - 1) % this.capacity] : null;
    return {
      frame: cur ? cur.frameNo : 0,
      total: newest ? newest.frameNo : 0,
      index: has ? cursor : 0,
      count,
      capacity: this.capacity,
      offset: has ? count - 1 - cursor : 0, // 0 = live
      isLive: has ? cursor === count - 1 : false,
      state: this.state,
    };
  }

  get frameInfo() {
    return this._makeInfo();
  }

  _emitFrame(slot, audio, isInstruction) {
    this._emit('frame', { fb: this._currentFb, audio, info: this._makeInfo(), isInstruction: !!isInstruction });
  }

  _emitRewind() {
    const slot = this._count ? this._slots[(this._head + this._cursor) % this.capacity] : null;
    if (!slot) return;
    this._emit('rewind', { fb: this._currentFb, info: this._makeInfo(), index: this._cursor, frame: slot.frameNo });
  }

  // ===========================================================================================
  // ROM loading
  // ===========================================================================================

  _loadOk(res) {
    if (res === false || res === null) return false;
    if (typeof res === 'number') return res >= 0;
    if (typeof res === 'object' && 'ok' in res) return !!res.ok;
    return true;
  }

  _resetTimeline() {
    this._head = 0;
    this._count = 0;
    this._cursor = 0;
    if (this._slots.length !== this.capacity) this._slots = new Array(this.capacity).fill(null);
    if (this._beforeHeadState && this._beforeHeadState.length) this._beforeHeadState.fill(0);
    if (this._thumbCache) this._thumbCache.clear();
  }

  // loadRom(uint8, name) -> { ok, error? }. Stops the loop, clears the timeline, initialises the
  // core, renders one frame so there is something to display (entry 0, frameNo 1, audio discarded),
  // and leaves the runtime 'paused' so the caller can draw or call play().
  loadRom(bytes, name = '') {
    let u8;
    if (bytes instanceof Uint8Array) u8 = bytes;
    else if (bytes instanceof ArrayBuffer) u8 = new Uint8Array(bytes);
    else if (bytes && bytes.buffer instanceof ArrayBuffer) u8 = new Uint8Array(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength);
    else return { ok: false, error: new TypeError('loadRom expects a Uint8Array or ArrayBuffer') };

    // Give listeners (ROM panel) a synchronous chance to flush pending SRAM while the outgoing
    // cartridge and its core state are still live. loadRom() wipes the machine immediately below.
    this._emit('beforeload', { name: String(name || '') });

    const romBytes = u8.slice(); // private copy so reset() can replay it
    let ok = true;
    let error = null;
    try {
      ok = this._loadOk(this.core.loadRom(romBytes, name));
      if (!ok) error = 'core.loadRom rejected the ROM';
    } catch (e) {
      ok = false;
      error = e;
    }

    if (!ok) {
      this.hasRom = false;
      this.romName = '';
      this._rom = null; // a failed load must not let reset() resurrect the previous ROM
      this._loopWanted = false;
      this._resetTimeline();
      this._currentFb.fill(0);
      this.state = 'error';
      this._emit('state', { state: this.state });
      this._emit('rom', { name, ok: false, error });
      return { ok: false, error };
    }

    this._rom = romBytes;
    this.hasRom = true;
    this.romName = name || '';
    this.stateSize = this._readStateSize();
    if (!this.stateSize && typeof this.core.stateBytes === 'function') {
      try { const v = this.core.stateBytes(); if (v) this.stateSize = v.length; } catch (e) { /* ignore */ }
    }
    this._ensureBuffers(); // fresh _beforeHeadState/_scratchState/_currentFb + empty thumb cache
    this._resetTimeline();
    this.buttons = 0;
    this._clearBpResume();
    this._acc = 0;
    this._lastTs = undefined;
    this._loopWanted = true;

    // Re-baseline watchpoints against the fresh machine.
    for (const [addr, wp] of this.watchpoints) {
      wp.value = this._peek(addr);
      wp.hits = 0;
      wp.changed = false;
    }

    // Seed frame: one frame renders a displayable picture; its audio is discarded on purpose.
    // Boot frame 0 is not replayable from a previous step (hasStep:false); its exact pixels are
    // kept in directFb, and the seed step's pre-state is the reference for slot 1 onward.
    let n = 0;
    try { n = this.core.stepFrame(0, this.color, this.muteMask) || 0; } catch (e) { n = 0; }
    void n;
    const slot = this._writeSlotFromCore(1, { buttons: 0, hasStep: false });
    if (slot) {
      slot.directFb = this._currentFb.slice();
      this._cacheThumb(1);
    }
    this.state = 'paused';

    this._emit('rom', { name: this.romName, ok: true });
    this._emitFrame(slot, EMPTY_I16, false);
    this._emit('state', { state: this.state });
    this._emitDebug(true);
    this._ensureLoop();
    return { ok: true };
  }

  // Reload the current ROM bytes fresh; clears timeline, breakpoints/watchpoints stay.
  reset() {
    if (!this._rom) return { ok: false };
    const name = this.romName;
    const bytes = this._rom;
    this.playbackStopForLoad();
    return this.loadRom(bytes, name);
  }

  // Used before reloading: leaves the runtime out of running/rewinding deterministically.
  playbackStopForLoad() {
    if (this.state === 'running') {
      this.state = 'paused';
      this._emit('pause', { reason: 'load' });
    }
    this._acc = 0;
    this._lastTs = undefined;
    this._clearBpResume();
    this._emit('state', { state: this.state });
  }

  // ===========================================================================================
  // Execution control
  // ===========================================================================================

  play() {
    if (!this.hasRom) return false;
    if (this.state === 'rewinding') this.rewindStop();
    if (this.state === 'running') return true;
    if (this.state !== 'paused' || this._count === 0) return false;
    this.state = 'running';
    // If we paused on a breakpoint, execute one frame before checking that PC again.
    this._bpReArmPc = this._lastBpHitAddr;
    this._lastBpHitAddr = -1;
    this._lastTs = undefined;
    this._acc = 0;
    this._emit('state', { state: this.state });
    this._ensureLoop();
    return true;
  }

  // pause(reason='user', extra?) -> boolean (true if it transitioned/stopped rewind)
  pause(reason = 'user', extra) {
    if (this.state === 'rewinding') {
      this.rewindStop();
      return true;
    }
    if (this.state !== 'running') return false;
    this.state = 'paused';
    if (reason !== 'breakpoint') this._lastBpHitAddr = -1;
    this._acc = 0;
    this._lastTs = undefined;
    const ev = { reason };
    if (extra) Object.assign(ev, extra);
    this._emit('pause', ev);
    this._emit('state', { state: this.state });
    this._emitDebug(true);
    return true;
  }

  // toggle() -> boolean (true if now running)
  toggle() {
    if (this.state === 'running' || this.state === 'rewinding') {
      this.pause('user');
      return false;
    }
    return this.play();
  }

  // Paused single frame from the current cursor state. Branches/truncates the future if rewound.
  // Emits 'frame' + 'debug'. Returns frameInfo (or null when no ROM).
  stepFrame() {
    if (!this.hasRom || this._count === 0) return null;
    if (this.state === 'rewinding') this.rewindStop();
    if (this.state === 'running') this.pause('step');
    if (this.state !== 'paused') return null;
    this._clearBpResume();
    const frameNo = this._nextFrameNo();
    const btns = this.buttons & 0xff;
    let n = 0;
    try {
      n = this.core.stepFrame(btns, this.color, this.muteMask) || 0;
    } catch (e) {
      this._fail(e);
      return null;
    }
    const slot = this._writeSlotFromCore(frameNo, { buttons: btns, hasStep: true });
    const audio = this._pullAudio(n);
    if (this.watchpoints.size) this._pollWatchpoints(); // record changes; already paused
    this._emitFrame(slot, audio, false);
    this._emitDebug(true);
    return this.frameInfo;
  }

  // Paused single instruction from the current cursor state. Replaces the cursor snapshot with the
  // post-instruction state + fb (no new timeline entry, frameNo unchanged), truncates any future
  // branch. Emits 'frame' { isInstruction: true } + 'debug'.
  stepInstruction() {
    if (!this.hasRom || this._count === 0) return null;
    if (this.state === 'rewinding') this.rewindStop();
    if (this.state === 'running') this.pause('step');
    if (this.state !== 'paused') return null;
    this._clearBpResume();
    let n = 0;
    try {
      n = this.core.stepInstruction(this.buttons, this.color) || 0;
    } catch (e) {
      this._fail(e);
      return null;
    }
    if (this._cursor < this._count - 1) {
      const cur = this._slotAt(this._cursor);
      const curFrameNo = cur ? cur.frameNo : 0;
      this._count = this._cursor + 1; // drop future branch
      this._dropFutureThumbs(curFrameNo);
    }
    const slot = this._slots[(this._head + this._cursor) % this.capacity];
    this._markSlotExact(slot); // frameNo untouched; exact mid-frame state + directFb
    const audio = this._pullAudio(n);
    if (this.watchpoints.size) this._pollWatchpoints();
    this._emitFrame(slot, audio, true);
    this._emitDebug(true);
    return this.frameInfo;
  }

  // Instruction burst from paused: executes instructions until a breakpoint is reached, a watchpoint
  // with pauseOnHit changes, the core frame counter advances by >4, or 2,000,000 instructions run.
  // No intermediate timeline entries: the cursor snapshot's state + fb are replaced (and the future
  // branch truncated), keeping timeline frame granularity. Audio from the burst is discarded.
  // Emits 'frame' { isInstruction: true }, 'pause' when stopped on a breakpoint/watchpoint, 'debug'.
  // Returns { stopped: 'breakpoint'|'watchpoint'|'budget'|'frame-limit'|'error', instr, pc, ... }.
  runUntil() {
    if (!this.hasRom || this._count === 0) return null;
    if (this.state === 'rewinding') this.rewindStop();
    if (this.state === 'running') this.pause('user');
    if (this.state !== 'paused') return null;

    const core = this.core;
    const bp = this.breakpoints;
    const wp = this.watchpoints;

    // Resume-from-breakpoint: allow one instruction past the PC we last stopped on.
    this._bpReArmPc = this._lastBpHitAddr;
    this._lastBpHitAddr = -1;

    let stopped = 'budget';
    let instr = 0;
    let pc = 0;
    let hit = null;
    let startFrame = 0;
    try { startFrame = core.getRegs()[15] | 0; } catch (e) { /* ignore */ }

    for (;;) {
      if (instr >= MAX_RUN_UNTIL_INSTR) { stopped = 'budget'; break; }
      if (bp.size) {
        let r = null;
        try { r = core.getRegs(); } catch (e) { /* ignore */ }
        pc = r ? r[5] >>> 0 : 0;
        // Breakpoint check: the first instruction after resuming from a breakpoint is skipped once.
        const skip = pc === this._bpReArmPc;
        this._bpReArmPc = -1;
        if (!skip && bp.has(pc)) { stopped = 'breakpoint'; break; }
      } else {
        this._bpReArmPc = -1;
      }
      try {
        core.stepInstruction(this.buttons, this.color);
      } catch (e) {
        this._fail(e);
        try { const re = core.getRegs(); if (re) pc = re[5] >>> 0; } catch (e2) { /* ignore */ }
        return { stopped: 'error', instr, pc, error: e };
      }
      instr += 1;
      if (wp.size) {
        hit = this._pollWatchpoints();
        if (hit) { stopped = 'watchpoint'; break; }
      }
      // Frame-limit check only every 256 instructions (keeps getRegs off the hot path).
      if ((instr & 255) === 0) {
        let rr = null;
        try { rr = core.getRegs(); } catch (e) { /* ignore */ }
        if (rr) {
          pc = rr[5] >>> 0;
          if (((rr[15] | 0) - startFrame) > MAX_RUN_UNTIL_FRAMES) { stopped = 'frame-limit'; break; }
        }
      }
    }

    // Final PC after the burst (re-read so watchpoint/frame-limit stops report the current PC).
    try { const rf = core.getRegs(); if (rf) pc = rf[5] >>> 0; } catch (e) { /* keep last */ }
    this._bpReArmPc = -1;
    if (stopped === 'breakpoint') this._lastBpHitAddr = pc;

    // Replace the cursor snapshot (truncating the future branch); frameNo is unchanged.
    if (this._cursor < this._count - 1) {
      const cur = this._slotAt(this._cursor);
      const curFrameNo = cur ? cur.frameNo : 0;
      this._count = this._cursor + 1;
      this._dropFutureThumbs(curFrameNo);
    }
    const slot = this._slots[(this._head + this._cursor) % this.capacity];
    this._markSlotExact(slot); // exact burst state + directFb

    this._emitFrame(slot, EMPTY_I16, true);
    if (stopped === 'watchpoint' && hit) {
      this._emit('pause', { reason: 'watchpoint', addr: hit.addr, from: hit.from, to: hit.to });
    } else if (stopped === 'breakpoint') {
      this._emit('pause', { reason: 'breakpoint', addr: pc });
    }
    this._emitDebug(true);

    const out = { stopped, instr, pc };
    if (stopped === 'watchpoint' && hit) { out.addr = hit.addr; out.from = hit.from; out.to = hit.to; }
    return out;
  }

  // One frame of the live loop. Returns false if the loop should stop (paused by breakpoint/watchpoint).
  _runningStep() {
    const core = this.core;
    if (this.breakpoints.size) {
      let pc = null;
      try {
        const r = core.getRegs();
        if (r) pc = r[5] >>> 0;
      } catch (e) {
        this._fail(e);
        return false;
      }
      // The first check after resuming from a breakpoint is skipped once, so play() makes progress.
      const skip = pc == null || pc === this._bpReArmPc;
      this._bpReArmPc = -1;
      if (!skip && this.breakpoints.has(pc)) {
        this._lastBpHitAddr = pc;
        this.pause('breakpoint', { addr: pc });
        return false;
      }
    } else {
      this._bpReArmPc = -1;
    }
    const frameNo = this._nextFrameNo();
    const btns = this.buttons & 0xff;
    let n = 0;
    try {
      n = core.stepFrame(btns, this.color, this.muteMask) || 0;
    } catch (e) {
      this._fail(e);
      return false;
    }
    const slot = this._writeSlotFromCore(frameNo, { buttons: btns, hasStep: true });
    const audio = this._pullAudio(n);
    const hit = this.watchpoints.size ? this._pollWatchpoints() : null;
    this._emitFrame(slot, audio, false);
    if (hit) {
      this._lastBpHitAddr = -1;
      this.pause('watchpoint', { addr: hit.addr, from: hit.from, to: hit.to });
      return false;
    }
    return true;
  }

  // ===========================================================================================
  // rAF loop (frame pacing + rewind auto-scrub + throttled debug)
  // ===========================================================================================

  _ensureLoop() {
    if (this._destroyed || !this._loopWanted || this._rafId) return;
    const raf = globalThis.requestAnimationFrame;
    if (typeof raf !== 'function') return;
    this._rafId = raf(this._tickBound);
  }

  _tick(ts) {
    this._rafId = 0;
    if (this._destroyed) return;
    const now = this._now();
    const t = typeof ts === 'number' && Number.isFinite(ts) ? ts : now;

    if (this.state === 'running') {
      if (this._lastTs === undefined) {
        this._lastTs = t;
      } else {
        let dt = t - this._lastTs;
        this._lastTs = t;
        if (!(dt > 0)) dt = 0;
        else if (dt > 250) dt = 250;
        this._acc += dt;
        let steps = Math.floor((this._acc + 1e-6) / FRAME_MS);
        if (steps > 0) {
          if (steps > MAX_CATCHUP) {
            steps = MAX_CATCHUP;
            this._acc = 0; // drop the backlog; never spiral
          } else {
            this._acc -= steps * FRAME_MS;
            if (this._acc > FRAME_MS) this._acc = FRAME_MS;
          }
          for (let i = 0; i < steps; i++) {
            if (this.state !== 'running') break;
            if (!this._runningStep()) break;
          }
        }
      }
    } else if (this.state === 'rewinding') {
      this._rewindTick();
    }

    this._emitDebug(false);
    if (this._loopWanted && !this._destroyed) this._ensureLoop();
  }

  // ===========================================================================================
  // Rewind / scrub
  // ===========================================================================================

  _rewindTick() {
    if (this._cursor <= 0) return; // oldest reached: stay in 'rewinding' until rewindStop()
    this._cursor -= 1;
    this._restoreSlot(this._cursor);
    this._emitDebug(false);
    this._emitRewind();
  }

  // Enter 'rewinding': pauses execution and auto-scrubs backward one entry per rAF tick, stopping
  // at the oldest entry. Safe to call when already paused. Emits 'pause' {reason:'rewind'} when it
  // interrupts running, 'state', and an immediate 'rewind' for the current snapshot.
  rewindStart() {
    if (!this.hasRom || this._count === 0) return false;
    if (this.state === 'rewinding') return true;
    if (this.state === 'running') {
      this._lastBpHitAddr = -1;
      this._emit('pause', { reason: 'rewind' });
    }
    this._clearBpResume();
    this._acc = 0;
    this._lastTs = undefined;
    this.state = 'rewinding';
    this._emit('state', { state: this.state });
    this._emitRewind();
    this._ensureLoop();
    return true;
  }

  // Stop auto-scrub; stays paused with wasm state already restored to the cursor.
  rewindStop() {
    if (this.state !== 'rewinding') return false;
    this.state = 'paused';
    this._emit('state', { state: this.state });
    this._emitDebug(true);
    return true;
  }

  // Restore the snapshot at logical index i (clamped). Cancels auto-rewind and pauses if running.
  // Emits 'rewind' + throttled 'debug'. One replay/restore — no debugger work — safe for dragging.
  scrubToIndex(i) {
    if (this._count === 0) return this.frameInfo;
    let idx = Math.floor(Number(i));
    if (!Number.isFinite(idx)) return this.frameInfo;
    if (idx < 0) idx = 0;
    else if (idx > this._count - 1) idx = this._count - 1;
    // Manual scrub must win over the auto-rewind rAF loop before restoring state.
    if (this.state === 'rewinding') this.rewindStop();
    if (this.state === 'running') this.pause('scrub');
    if (idx !== this._cursor) {
      this._cursor = idx;
      this._restoreSlot(idx);
    }
    this._emitRewind();
    this._emitDebug(false);
    return this.frameInfo;
  }

  scrubToFraction(f) {
    f = Number(f);
    if (!Number.isFinite(f)) return this.frameInfo;
    if (f < 0) f = 0;
    else if (f > 1) f = 1;
    return this.scrubToIndex(Math.round(f * (this._count - 1)));
  }

  scrubBy(delta) {
    const d = Math.trunc(Number(delta)) || 0;
    return this.scrubToIndex(this._cursor + d);
  }

  stepBack() {
    if (!this.hasRom || this._count === 0) return null;
    if (this.state === 'rewinding') this.rewindStop();
    if (this.state === 'running') this.pause('step');
    if (this._cursor <= 0) return this.frameInfo;
    this._clearBpResume();
    this._cursor -= 1;
    this._restoreSlot(this._cursor);
    this._emitRewind();
    this._emitDebug(true);
    return this.frameInfo;
  }

  // Move cursor +1 within the timeline (paused). At the newest entry this is a pure no-op: it does
  // NOT execute a frame.
  stepForward() {
    if (!this.hasRom || this._count === 0) return null;
    if (this.state === 'rewinding') this.rewindStop();
    if (this._cursor >= this._count - 1) return this.frameInfo; // live: no-op
    if (this.state === 'running') this.pause('step');
    this._clearBpResume();
    this._cursor += 1;
    this._restoreSlot(this._cursor);
    this._emitRewind();
    this._emitDebug(true);
    return this.frameInfo;
  }

  // Public restore helper: same as scrubToIndex.
  restoreFrom(i) {
    return this.scrubToIndex(i);
  }

  // ===========================================================================================
  // Timeline queries
  // ===========================================================================================

  // { capacity, count, cursor, head, frames: number[] } — frames[i] is the frameNo of snapshot i.
  timeline() {
    const frames = new Array(this._count);
    for (let i = 0; i < this._count; i++) {
      frames[i] = this._slots[(this._head + i) % this.capacity].frameNo;
    }
    return {
      capacity: this.capacity,
      count: this._count,
      cursor: this._count ? this._cursor : 0,
      head: this._head,
      frames,
    };
  }

  snapshotFrameNo(i) {
    const slot = this._slotAt(i);
    return slot ? slot.frameNo : -1;
  }

  // Uint8Array of snapshot i's framebuffer (160x144 RGBA), or null if out of range.
  // - cursor: the live displayed buffer (no work)
  // - cached keyframe / exact-pixel direct slot: instant cache hit
  // - otherwise: non-destructive replay from prevState, restoring live wasm state + fb afterwards
  getSnapshotFb(i) {
    const slot = this._slotAt(i);
    if (!slot) return null;
    if (i === this._cursor) return this._currentFb;
    const cached = this._touchThumb(slot.frameNo);
    if (cached) return cached;
    if (!slot.hasStep) {
      if (slot.directFb) {
        this._putThumb(slot.frameNo, slot.directFb.slice());
        return slot.directFb;
      }
      return null;
    }
    if (this.stateSize <= 0 || !this._scratchState) return null;
    const sv = this._stateView();
    if (!sv) return null;
    const prev = i > 0
      ? (this._slots[(this._head + i - 1) % this.capacity] || {}).state
      : this._beforeHeadState;
    if (!prev || prev.length !== this.stateSize) return null;
    const n = Math.min(sv.length, this._scratchState.length);
    this._scratchState.set(sv.subarray(0, n));
    let out = null;
    try {
      this._loadStateFrom(prev);
      this.core.stepFrame(slot.buttons, this.color, this.muteMask);
      out = new Uint8Array(FB_BYTES);
      this._copyWasmFbInto(out);
      this._putThumb(slot.frameNo, out);
    } catch (e) {
      out = null;
    } finally {
      // Live emulator state and displayed pixels must be byte-for-byte untouched by the peek.
      this._loadStateFrom(this._scratchState);
      this._writeWasmFb(this._currentFb);
    }
    return out;
  }

  getSnapshotStateBytes(i) {
    const slot = this._slotAt(i);
    return slot ? slot.state : null;
  }

  // Back-compat: packed state + fb for snapshot i (state first, then 92160 fb bytes). Built on
  // demand; no live shared buffer is kept per slot anymore.
  getSnapshotAt(i) {
    const slot = this._slotAt(i);
    if (!slot) return null;
    const fb = this.getSnapshotFb(i);
    if (!fb) return null;
    const buf = new Uint8Array(slot.state.length + FB_BYTES);
    buf.set(slot.state, 0);
    buf.set(fb.subarray(0, FB_BYTES), slot.state.length);
    return buf;
  }

  // Uint8Array of the currently displayed framebuffer (snapshot at cursor). Shared buffer, valid
  // until the next step/restore. Returns a shared zeroed buffer only before any ROM is loaded.
  getFb() {
    return this._count === 0 ? EMPTY_FB : this._currentFb;
  }

  // ===========================================================================================
  // Settings
  // ===========================================================================================

  setButtons(mask) {
    const v = (Number(mask) | 0) & 0xff;
    if (v === this.buttons) return;
    this.buttons = v;
    this._emit('state', { state: this.state });
  }

  setButton(name, down) {
    const bit = BUTTON_BITS[String(name).toLowerCase()];
    if (bit === undefined) return;
    const mask = down ? (this.buttons | (1 << bit)) : (this.buttons & ~(1 << bit));
    this.setButtons(mask);
  }

  // Changing colour while paused re-renders the displayed frame so the display updates at once:
  // replay snapshot[cursor] from snapshot[cursor-1]'s state with the new colour (recorded slot
  // buttons, audio discarded), refreshing _currentFb without changing timeline count/frameNo/
  // cursor. All cached pixels are colour-dependent, so the runtime thumbnail cache is dropped.
  // Non-replayable cursor slots (boot frame, instruction-stepped) keep their pixels.
  setColor(value) {
    let v = Number(value) | 0;
    if (v < 0) v = 0;
    else if (v > 3) v = 3;
    if (v === this.color) return;
    this.color = v;
    this._thumbCache.clear();

    if (this.state === 'paused' && this.hasRom && this._count > 0) {
      const slot = this._slotAt(this._cursor);
      if (slot && slot.hasStep) {
        try {
          this._restoreSlot(this._cursor); // replays with new color; wasm state stays == slot.state
          if (slot.frameNo % KEYFRAME_STRIDE === 0 || slot.frameNo <= 1) this._cacheThumb(slot.frameNo);
        } catch (e) { /* keep previous pixels; the colour field is still updated */ }
        this._emit('state', { state: this.state });
        this._emitRewind();
        this._emitDebug(true);
        return;
      }
    }
    this._emit('state', { state: this.state });
  }

  setGrid(value) {
    const v = !!value;
    if (v === this.grid) return;
    this.grid = v;
    this._emit('state', { state: this.state });
  }

  setMuteMask(mask) {
    const v = (Number(mask) | 0) & 0x0f;
    if (v === this.muteMask) return;
    this.muteMask = v;
    this._emit('state', { state: this.state });
  }

  setVolume(value) {
    let v = Number(value);
    if (!Number.isFinite(v)) return;
    if (v < 0) v = 0;
    else if (v > 1) v = 1;
    if (v === this.volume) return;
    this.volume = v;
    this._emit('state', { state: this.state });
  }

  // ===========================================================================================
  // Breakpoints
  // ===========================================================================================

  addBreakpoint(addr) {
    const a = Number(addr) & 0xffff;
    if (!this.breakpoints.has(a)) {
      this.breakpoints.add(a);
      this._emit('state', { state: this.state });
    }
    return this;
  }

  removeBreakpoint(addr) {
    const a = Number(addr) & 0xffff;
    const had = this.breakpoints.delete(a);
    if (had) this._emit('state', { state: this.state });
    return had;
  }

  // toggleBreakpoint(addr) -> boolean (true if the address is now a breakpoint)
  toggleBreakpoint(addr) {
    const a = Number(addr) & 0xffff;
    if (this.breakpoints.has(a)) {
      this.breakpoints.delete(a);
      this._emit('state', { state: this.state });
      return false;
    }
    this.breakpoints.add(a);
    this._emit('state', { state: this.state });
    return true;
  }

  hasBreakpoint(addr) {
    return this.breakpoints.has(Number(addr) & 0xffff);
  }

  setBreakpoints(iterable) {
    this.breakpoints.clear();
    if (iterable) for (const a of iterable) this.breakpoints.add(Number(a) & 0xffff);
    this._emit('state', { state: this.state });
  }

  // ===========================================================================================
  // Watchpoints
  // ===========================================================================================

  _peek(addr) {
    try { return this.core.peek(addr) & 0xff; } catch (e) { return 0; }
  }

  // addWatchpoint(addr, { pauseOnHit = true }) -> the watchpoint record
  addWatchpoint(addr, opts = {}) {
    const a = Number(addr) & 0xffff;
    const pauseOnHit = opts && opts.pauseOnHit !== undefined ? !!opts.pauseOnHit : true;
    let wp = this.watchpoints.get(a);
    if (wp) {
      wp.pauseOnHit = pauseOnHit;
      return wp;
    }
    wp = { value: this._peek(a), pauseOnHit, hits: 0, changed: false };
    this.watchpoints.set(a, wp);
    this._emit('state', { state: this.state });
    return wp;
  }

  removeWatchpoint(addr) {
    const a = Number(addr) & 0xffff;
    const had = this.watchpoints.delete(a);
    if (had) this._emit('state', { state: this.state });
    return had;
  }

  // toggleWatchpoint(addr) -> boolean (true if the address is now watched)
  toggleWatchpoint(addr) {
    const a = Number(addr) & 0xffff;
    if (this.watchpoints.has(a)) {
      this.watchpoints.delete(a);
      this._emit('state', { state: this.state });
      return false;
    }
    this.addWatchpoint(a, { pauseOnHit: true });
    return true;
  }

  // setWatchpoints(iterable) accepts numbers, [addr, opts] pairs, or { addr, pauseOnHit } objects.
  setWatchpoints(iterable) {
    this.watchpoints.clear();
    if (iterable) {
      for (const item of iterable) {
        if (typeof item === 'number') this.addWatchpoint(item, {});
        else if (Array.isArray(item)) this.addWatchpoint(item[0], item[1] || {});
        else if (item && typeof item === 'object' && item.addr !== undefined) this.addWatchpoint(item.addr, item);
      }
    }
    this._emit('state', { state: this.state });
  }

  clearWatchpointHits() {
    for (const wp of this.watchpoints.values()) {
      wp.hits = 0;
      wp.changed = false;
    }
  }

  // Read every watchpoint, record changes, and return the first pause-worthy hit (or null).
  // Reuses this._hit: consume its fields before the next poll.
  _pollWatchpoints() {
    const hit = this._hit;
    let found = null;
    for (const [addr, wp] of this.watchpoints) {
      let v;
      try { v = this.core.peek(addr) & 0xff; } catch (e) { continue; }
      if (v !== wp.value) {
        const from = wp.value;
        wp.value = v;
        wp.hits += 1;
        wp.changed = true;
        if (wp.pauseOnHit && !found) {
          hit.addr = addr;
          hit.from = from;
          hit.to = v;
          found = hit;
        }
      }
    }
    return found;
  }

  // ===========================================================================================
  // Teardown
  // ===========================================================================================

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._loopWanted = false;
    if (this._rafId) {
      const caf = globalThis.cancelAnimationFrame;
      if (typeof caf === 'function') { try { caf(this._rafId); } catch (e) { /* ignore */ } }
      this._rafId = 0;
    }
    this._listeners.clear();
    this._onAny = null;
    this._slots.fill(null);
    if (this._thumbCache) this._thumbCache.clear();
    this._beforeHeadState = new Uint8Array(0);
    this._scratchState = new Uint8Array(0);
    this._count = 0;
    this._cursor = 0;
    this._head = 0;
    this._rom = null;
    this.hasRom = false;
    this.state = 'idle';
  }
}
return { Runtime };
})();

/* ---- debugger.js — hardware debugger panel ---- */
const { createDebugger } = (() => {
// debugger.js — fragment 04: hardware debugger panel for the Chromatic web studio.
//
//   createDebugger({ mount, runtime }) -> { refresh(), setTab(name), destroy() }
//
// Builds its own DOM inside `mount` (expected to be #debugger), owns no global
// state, and talks to the emulator only through `runtime` (see NOTES.md).
// Vanilla ES2022 module, no dependencies.

const TABS = [
  { id: 'regs', label: 'Registers' },
  { id: 'disasm', label: 'Disasm' },
  { id: 'vram', label: 'VRAM' },
  { id: 'objects', label: 'Objects' },
];

const TAB_ALIASES = {
  regs: 'regs', registers: 'regs', register: 'regs', cpu: 'regs',
  disasm: 'disasm', disassembly: 'disasm', asm: 'disasm',
  vram: 'vram', tiles: 'vram', tilemap: 'vram',
  objects: 'objects', object: 'objects', oam: 'objects', sprites: 'objects',
  palettes: 'objects', palette: 'objects',
};

const MODE_NAMES = ['HBlank', 'VBlank', 'OAM', 'Transfer'];
const COLOR_NAMES = ['RAW', 'UVC', 'LCD', 'DMG'];
const MBC_NAMES = { 0: 'ROM ONLY', 1: 'MBC1', 2: 'MBC2', 3: 'MBC3', 5: 'MBC5' };

const DIS_ROWS = 10;
const OAM_COUNT = 40;
const OV_SCALE = 2;      // overlay backing resolution multiplier for tile grids
const MAP_OV_SCALE = 2;  // overlay backing resolution multiplier for the tilemap

const FLAG_BITS = [['Z', 7], ['N', 6], ['H', 5], ['C', 4]];

// core.getRegs() layout: AF BC DE HL SP PC IME halted doubleSpeed LY mode
// LCDC STAT IF IE frameCount mCycles mbcType romBank ramBank
const BIT_GROUPS = [
  { id: 'lcdc', ref: 11, label: 'LCDC', bits: [[7, 'LCD ON'], [6, 'WIN 9C00'], [5, 'WIN ON'], [4, 'DATA 8000'], [3, 'BG 9C00'], [2, 'OBJ 8x16'], [1, 'OBJ ON'], [0, 'BG ON']] },
  { id: 'stat', ref: 12, label: 'STAT', bits: [[6, 'LYC IRQ'], [5, 'MODE 2 IRQ'], [4, 'MODE 1 IRQ'], [3, 'MODE 0 IRQ'], [2, 'LYC=LY']] },
  { id: 'if', ref: 13, label: 'IF', bits: [[4, 'JOYPAD'], [3, 'SERIAL'], [2, 'TIMER'], [1, 'LCD'], [0, 'VBLANK']] },
  { id: 'ie', ref: 14, label: 'IE', bits: [[4, 'JOYPAD'], [3, 'SERIAL'], [2, 'TIMER'], [1, 'LCD'], [0, 'VBLANK']] },
];

const IO_REGS = [
  ['LCDC', 0xFF40], ['STAT', 0xFF41], ['SCY', 0xFF42], ['SCX', 0xFF43],
  ['LY', 0xFF44], ['LYC', 0xFF45], ['WY', 0xFF4A], ['WX', 0xFF4B],
];

const REG_DEFS = [
  ['A', 'A', 'u8'], ['F', 'F', 'u8'], ['B', 'B', 'u8'], ['C', 'C', 'u8'], ['D', 'D', 'u8'], ['E', 'E', 'u8'],
  ['H', 'H', 'u8'], ['L', 'L', 'u8'],
  ['AF', 'AF', 'u16'], ['BC', 'BC', 'u16'], ['DE', 'DE', 'u16'], ['HL', 'HL', 'u16'], ['SP', 'SP', 'u16'], ['PC', 'PC', 'u16 is-pc'],
  ['IME', 'IME', 'text'], ['HALT', 'HALTED', 'text'], ['SPEED', 'SPEED', 'text'],
  ['LY', 'LY', 'u8'], ['MODE', 'MODE', 'text'], ['FRAMES', 'PPU FRAMES', 'text'],
  ['MCYCLES', 'M-CYCLES', 'text'], ['MBC', 'MBC TYPE', 'text'], ['ROMBANK', 'ROM BANK', 'u8'], ['RAMBANK', 'RAM BANK', 'u8'],
];

const SKELETON = `
<header class="dbg-head">
  <div class="dbg-head-top">
    <div class="dbg-brand">
      <span class="dbg-mark" aria-hidden="true"></span>
      <h2 class="dbg-title">Hardware debugger</h2>
      <span class="dbg-live is-idle" data-ref="live" role="status">
        <span class="dbg-live-dot" aria-hidden="true"></span>
        <span class="dbg-live-text" data-ref="live-text">READY</span>
        <span class="dbg-live-reason" data-ref="live-reason" hidden></span>
      </span>
    </div>
    <button type="button" class="dbg-fold" aria-expanded="true">Collapse</button>
  </div>
  <div class="dbg-tabs" role="tablist" aria-label="Debugger views" data-ref="tablist"></div>
</header>

<div class="dbg-empty" data-ref="empty" hidden>
  <div class="dbg-empty-card">
    <span class="dbg-empty-kicker"><i aria-hidden="true"></i>Slot empty</span>
    <p class="dbg-empty-title">No cartridge loaded</p>
    <p class="dbg-empty-body">Load a cartridge to inspect CPU registers, disassembly, VRAM, sprites and palettes.</p>
    <div class="dbg-empty-strip" aria-hidden="true"><span>0000</span><span>4000</span><span>8000</span><span>C000</span></div>
  </div>
</div>

<div class="dbg-body" data-ref="body">

  <section class="dbg-panel" id="dbg-panel-regs" role="tabpanel" aria-labelledby="dbg-tab-regs" data-panel="regs" tabindex="0">
    <div class="dbg-sec-head"><span class="dbg-kicker">CPU registers</span><span class="dbg-meta">gb_get_regs()</span></div>
    <div class="dbg-flagbar" data-ref="flagbar"><span class="dbg-micro">Flags</span></div>
    <div class="dbg-sec-head"><span class="dbg-kicker">Register file</span><span class="dbg-meta">8-bit · 16-bit · system</span></div>
    <div class="dbg-reg-grid" data-ref="reg-grid"></div>
    <div class="dbg-sec-head"><span class="dbg-kicker">Decoded control bits</span><span class="dbg-meta">LCDC · STAT · IF · IE</span></div>
    <div class="dbg-decode-grid" data-ref="decode-grid"></div>
    <div class="dbg-sec-head"><span class="dbg-kicker">I/O registers</span><span class="dbg-meta">via gb_peek</span></div>
    <div class="dbg-io-grid" data-ref="io-grid"></div>
  </section>

  <section class="dbg-panel" id="dbg-panel-disasm" role="tabpanel" aria-labelledby="dbg-tab-disasm" data-panel="disasm" tabindex="0" hidden>
    <div class="dbg-sec-head"><span class="dbg-kicker">Disassembly</span><span class="dbg-meta">PC <b data-ref="dis-pc">----</b> · <span data-ref="dis-mode">follow PC</span></span></div>
    <div class="dbg-toolbar">
      <label class="dbg-check" title="Disassemble from the live program counter">
        <input type="checkbox" data-ref="follow" checked><span>Follow PC</span>
      </label>
      <div class="dbg-field">
        <label class="dbg-micro" for="dbg-goto">Go to address</label>
        <div class="dbg-input-group">
          <span class="dbg-prefix" aria-hidden="true">0x</span>
          <input id="dbg-goto" class="dbg-input" data-ref="goto" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="6" placeholder="0100">
          <button type="button" class="dbg-btn dbg-btn-sq" data-ref="goto-go">Go</button>
        </div>
      </div>
      <div class="dbg-field">
        <label class="dbg-micro" for="dbg-bp-add">Add breakpoint</label>
        <div class="dbg-input-group">
          <span class="dbg-prefix" aria-hidden="true">0x</span>
          <input id="dbg-bp-add" class="dbg-input" data-ref="bp-input" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="6" placeholder="C0A4">
          <button type="button" class="dbg-btn dbg-btn-sq" data-ref="bp-set">Set</button>
        </div>
      </div>
      <div class="dbg-actions">
        <button type="button" class="dbg-btn dbg-btn-primary" data-ref="run-until">Run to breakpoint</button>
        <button type="button" class="dbg-btn" data-ref="step-instr" title="Execute one instruction from the current state">Step instr</button>
      </div>
    </div>
    <div class="dbg-disasm" data-ref="disasm" role="group" aria-label="Disassembly"></div>
    <div class="dbg-split">
      <section class="dbg-card dbg-bp-card" aria-label="Breakpoints">
        <header class="dbg-card-head"><span class="dbg-kicker">Breakpoints</span><span class="dbg-count" data-ref="bp-count">0</span></header>
        <div class="dbg-bp-list" data-ref="bp-list"></div>
        <p class="dbg-note">Click a row or its gutter dot to toggle a breakpoint. Execution pauses before the marked instruction runs.</p>
      </section>
      <section class="dbg-card dbg-wp-card" aria-label="Watchpoints">
        <header class="dbg-card-head"><span class="dbg-kicker">Watchpoints</span><span class="dbg-count" data-ref="wp-count">0</span></header>
        <form class="dbg-wp-form" data-ref="wp-form" novalidate>
          <label class="dbg-sr-only" for="dbg-wp-add">Watchpoint address in hex</label>
          <div class="dbg-input-group">
            <span class="dbg-prefix" aria-hidden="true">0x</span>
            <input id="dbg-wp-add" class="dbg-input" data-ref="wp-input" type="text" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="6" placeholder="C123">
            <button type="submit" class="dbg-btn dbg-btn-sq">Watch</button>
          </div>
          <button type="button" class="dbg-btn dbg-btn-quiet" data-ref="wp-clear">Clear</button>
        </form>
        <div class="dbg-table-wrap">
          <table class="dbg-table dbg-wp-table">
            <caption class="dbg-sr-only">Watched addresses with live value and hit count</caption>
            <thead><tr><th scope="col">Addr</th><th scope="col">Value</th><th scope="col">Hits</th><th scope="col">On hit</th><th scope="col"><span class="dbg-sr-only">Remove</span></th></tr></thead>
            <tbody data-ref="wp-body"></tbody>
          </table>
        </div>
        <p class="dbg-wp-empty" data-ref="wp-empty">No watchpoints. Add an address to track its value and hit count.</p>
      </section>
    </div>
  </section>

  <section class="dbg-panel" id="dbg-panel-vram" role="tabpanel" aria-labelledby="dbg-tab-vram" data-panel="vram" tabindex="0" hidden>
    <div class="dbg-vram-bar">
      <div class="dbg-bar-group">
        <span class="dbg-micro">Tile bank</span>
        <div class="dbg-seg" role="group" aria-label="Highlight tile data bank">
          <button type="button" class="dbg-seg-btn" data-bank="0" aria-pressed="true" title="Highlight bank 0 tile data">Bank 0</button>
          <button type="button" class="dbg-seg-btn" data-bank="1" aria-pressed="false" title="Highlight bank 1 tile data (CGB only)">Bank 1</button>
        </div>
      </div>
      <div class="dbg-bar-group">
        <span class="dbg-micro">Tilemap</span>
        <div class="dbg-seg" role="group" aria-label="Tilemap select">
          <button type="button" class="dbg-seg-btn" data-map="0" aria-pressed="true" title="Tilemap at 9800">9800</button>
          <button type="button" class="dbg-seg-btn" data-map="1" aria-pressed="false" title="Tilemap at 9C00">9C00</button>
        </div>
      </div>
      <label class="dbg-check" title="Draw 8x8 tile cell lines over the rasters">
        <input type="checkbox" data-ref="grid" checked><span>Grid overlay</span>
      </label>
      <div class="dbg-readout">
        <span class="dbg-micro">SCX</span><b data-ref="scx">0x00 · 0</b>
        <span class="dbg-micro">SCY</span><b data-ref="scy">0x00 · 0</b>
        <span class="dbg-micro">View</span><b data-ref="vram-mode">RAW</b>
      </div>
    </div>
    <div class="dbg-vram-grid">
      <figure class="dbg-frame dbg-frame-bank is-focus" data-bankframe="0">
        <figcaption class="dbg-frame-cap"><span class="dbg-kicker">Tiles · bank 0</span><span class="dbg-addr">8000–97FF</span></figcaption>
        <div class="dbg-canvas-box dbg-ratio-tiles">
          <canvas data-ref="cv0" width="128" height="192" aria-label="Tile data, VRAM bank 0, 128 by 192 pixels"></canvas>
          <canvas class="dbg-overlay" data-ref="ov0" width="256" height="384" aria-hidden="true"></canvas>
        </div>
      </figure>
      <figure class="dbg-frame dbg-frame-bank" data-bankframe="1">
        <figcaption class="dbg-frame-cap"><span class="dbg-kicker">Tiles · bank 1</span><span class="dbg-cap-right"><span class="dbg-tag">CGB</span><span class="dbg-addr">8000–97FF</span></span></figcaption>
        <div class="dbg-canvas-box dbg-ratio-tiles">
          <canvas data-ref="cv1" width="128" height="192" aria-label="Tile data, VRAM bank 1, 128 by 192 pixels"></canvas>
          <canvas class="dbg-overlay" data-ref="ov1" width="256" height="384" aria-hidden="true"></canvas>
        </div>
      </figure>
      <figure class="dbg-frame dbg-frame-map">
        <figcaption class="dbg-frame-cap"><span class="dbg-kicker">Tilemap · <span data-ref="map-name">9800</span></span><span class="dbg-addr" data-ref="map-range">9800–9BFF</span></figcaption>
        <div class="dbg-canvas-box dbg-ratio-map">
          <canvas data-ref="cvMap" width="256" height="256" aria-label="Tilemap, 256 by 256 pixels, with viewport outline"></canvas>
          <canvas class="dbg-overlay" data-ref="ovMap" width="512" height="512" aria-hidden="true"></canvas>
        </div>
      </figure>
    </div>
    <p class="dbg-note">Tile data 8000–97FF (384 tiles · 16 × 24) · tilemap 9800 / 9C00 (32 × 32 tiles) · viewport outline 160 × 144 at SCX/SCY, wrapped at 256. Bank 1 is CGB only.</p>
  </section>

  <section class="dbg-panel" id="dbg-panel-objects" role="tabpanel" aria-labelledby="dbg-tab-objects" data-panel="objects" tabindex="0" hidden>
    <div class="dbg-obj-grid">
      <section class="dbg-card dbg-oam-card" aria-label="OAM sprite table">
        <header class="dbg-card-head"><span class="dbg-kicker">OAM · 40 sprites</span><span class="dbg-meta" data-ref="oam-meta">—</span></header>
        <div class="dbg-table-wrap dbg-oam-wrap">
          <table class="dbg-table dbg-oam-table">
            <caption class="dbg-sr-only">Object attribute memory: 40 sprites with position, tile and attribute bits</caption>
            <thead><tr><th scope="col">#</th><th scope="col">Y raw</th><th scope="col">Y scr</th><th scope="col">X raw</th><th scope="col">X scr</th><th scope="col">Tile</th><th scope="col">Attributes</th></tr></thead>
            <tbody data-ref="oam-body"></tbody>
          </table>
        </div>
        <p class="dbg-note">On screen when raw X is 1–167 and raw Y is 9–159 (8×8) or 1–159 (8×16). Screen coordinates are raw − 16 (Y) and raw − 8 (X).</p>
      </section>
      <section class="dbg-card dbg-pal-card" aria-label="Palettes">
        <header class="dbg-card-head"><span class="dbg-kicker">Palettes · RGB555</span><span class="dbg-meta">gb_debug_palettes(0) · rgba</span></header>
        <div class="dbg-pal-grid" data-ref="pal-grid"></div>
        <p class="dbg-note" data-ref="pal-note">gb_debug_palettes(raw) returns 64 RGBA colours (BG 0–7, then OBJ 0–7, 4 shades each). Each swatch is that colour; its label is the RGB555 code r5 | g5&lt;&lt;5 | b5&lt;&lt;10 (r bits 0–4, g 5–9, b 10–14) in hex and decimal.</p>
      </section>
    </div>
  </section>

</div>
`;

function createDebugger({ mount, runtime } = {}) {
  if (!mount || typeof mount.replaceChildren !== 'function') {
    throw new Error('createDebugger: mount element is required');
  }
  if (!runtime) throw new Error('createDebugger: runtime is required');

  const doc = mount.ownerDocument || document;

  // ---------------------------------------------------------------- helpers
  const hex = (v, n = 2) => (Number(v) >>> 0).toString(16).toUpperCase().padStart(n, '0');
  const hexAddr = (addr) => hex((addr >>> 0) & 0xFFFF, 4);
  const bin8 = (v) => (v & 0xFF).toString(2).padStart(8, '0');

  function h(tag, cls, text) {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  const raf = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame.bind(globalThis)
    : (fn) => setTimeout(() => fn(Date.now()), 16);
  const caf = typeof cancelAnimationFrame === 'function'
    ? cancelAnimationFrame.bind(globalThis)
    : (id) => clearTimeout(id);

  // ------------------------------------------------------------ module state
  let destroyed = false;
  let rafId = 0;
  let activeTab = 'regs';
  let mode = 'idle';          // idle | running | paused
  let pauseReason = '';
  let pauseAddr = null;
  let lastHasRom = null;

  let followPC = true;
  let viewAddr = null;
  let bpSig = null;

  const vram = { focusBank: 0, mapSel: 0, grid: true, images: {}, bad: {} };
  const localBps = new Set();
  const localWatch = new Map();
  const wpRows = new Map();   // addr -> row record (persist across refreshes)
  const wpSeen = new Map();   // addr -> last observed byte

  const timers = new Set();
  const invalidTimers = new Map();
  const warned = new Set();
  const unsubs = [];

  function later(fn, ms) {
    const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
    return id;
  }

  function warnOnce(tag, err) {
    if (warned.has(tag)) return;
    warned.add(tag);
    try { console.warn('[debugger] ' + tag + ':', err && err.message ? err.message : err); } catch { /* ignore */ }
  }

  function parseHex(str) {
    if (typeof str !== 'string') return null;
    const s = str.trim().replace(/^0x/i, '').replace(/^#/, '');
    if (!/^[0-9a-fA-F]{1,4}$/.test(s)) return null;
    return parseInt(s, 16) & 0xFFFF;
  }

  function coreApi() { return runtime.core || runtime; }

  function callCore(name, ...args) {
    const c = coreApi();
    if (!c || typeof c[name] !== 'function') return undefined;
    try { return c[name](...args); } catch (err) { warnOnce(name, err); return undefined; }
  }

  function readRegs() {
    const c = coreApi();
    if (!c || typeof c.getRegs !== 'function') return null;
    try {
      const r = c.getRegs();
      if (!r || typeof r.length !== 'number' || r.length < 20) return null;
      return r;
    } catch (err) { warnOnce('getRegs', err); return null; }
  }

  function peek(addr) {
    const c = coreApi();
    if (!c || typeof c.peek !== 'function') return null;
    try {
      const v = c.peek(addr & 0xFFFF);
      return typeof v === 'number' && Number.isFinite(v) ? (v & 0xFF) : null;
    } catch (err) { warnOnce('peek', err); return null; }
  }

  function romLoaded() {
    const v = runtime.hasRom;
    if (typeof v === 'function') {
      try { return !!v(); } catch (err) { warnOnce('hasRom', err); return false; }
    }
    if (v === undefined || v === null) return true; // runtime does not expose it; assume active
    return !!v;
  }

  // -------------------------------------------------------------- build DOM
  const root = h('div', 'dbg-root');
  root.innerHTML = SKELETON;
  mount.replaceChildren(root);
  const fold = root.querySelector('.dbg-fold');
  fold.addEventListener('click', () => {
    const collapsed = root.classList.toggle('is-folded');
    fold.setAttribute('aria-expanded', String(!collapsed));
    fold.textContent = collapsed ? 'Expand' : 'Collapse';
    if (!collapsed) schedule();
  });

  const q = (name) => root.querySelector('[data-ref="' + name + '"]');
  const refs = {};
  for (const el of root.querySelectorAll('[data-ref]')) refs[el.dataset.ref] = el;

  const tablistEl = refs.tablist;
  const tabEls = {};
  const panelEls = {};

  for (const t of TABS) {
    const btn = h('button', 'dbg-tab', t.label);
    btn.type = 'button';
    btn.id = 'dbg-tab-' + t.id;
    btn.dataset.tab = t.id;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-controls', 'dbg-panel-' + t.id);
    btn.setAttribute('aria-selected', t.id === activeTab ? 'true' : 'false');
    btn.tabIndex = t.id === activeTab ? 0 : -1;
    tablistEl.append(btn);
    tabEls[t.id] = btn;
    panelEls[t.id] = root.querySelector('[data-panel="' + t.id + '"]');
  }

  // ---- registers
  const regEls = [];
  for (const [key, label, cls] of REG_DEFS) {
    const isPc = cls.includes('is-pc');
    const cell = h('div', 'dbg-cell' + (isPc ? ' is-pc' : ''));
    cell.append(h('span', 'dbg-cell-k', label));
    const vCls = cls.includes('u8') ? ' is-u8' : cls.includes('u16') ? ' is-u16' : ' is-text';
    const v = h('span', 'dbg-cell-v' + vCls, '—');
    cell.append(v);
    refs['reg-grid'].append(cell);
    regEls.push({ key, v });
  }

  const flagEls = {};
  for (const [name, bit] of FLAG_BITS) {
    const chip = h('span', 'dbg-chip dbg-flag');
    chip.title = name + ' flag · F bit ' + bit;
    const num = h('i', null, '0');
    chip.append(h('b', null, name), num);
    refs.flagbar.append(chip);
    flagEls[name] = { el: chip, num, bit };
  }

  const bitGroups = [];
  for (const def of BIT_GROUPS) {
    const box = h('div', 'dbg-decode');
    box.dataset.group = def.id;
    const head = h('div', 'dbg-decode-head');
    const valEl = h('span', 'dbg-hex', '—');
    head.append(h('span', 'dbg-micro', def.label), valEl);
    box.append(head);
    const bits = h('div', 'dbg-bits');
    bits.dataset.group = def.id;
    const chips = [];
    for (const [bit, label] of def.bits) {
      const chip = h('span', 'dbg-chip dbg-bit');
      chip.dataset.bit = String(bit);
      chip.append(h('i', null, String(bit)), doc.createTextNode(label));
      bits.append(chip);
      chips.push({ b: bit, el: chip });
    }
    box.append(bits);
    refs['decode-grid'].append(box);
    bitGroups.push({ id: def.id, ref: def.ref, valEl, chips });
  }

  const ioEls = [];
  for (const [name, addr] of IO_REGS) {
    const cell = h('div', 'dbg-cell dbg-io-cell');
    const k = h('span', 'dbg-cell-k');
    k.append(doc.createTextNode(name + ' '), h('span', 'dbg-io-addr', hex(addr, 4)));
    const v = h('span', 'dbg-cell-v is-u8', '··');
    cell.append(k, v);
    refs['io-grid'].append(cell);
    ioEls.push({ addr, v });
  }

  // ---- disasm rows
  const disRows = [];
  for (let i = 0; i < DIS_ROWS; i++) {
    const btn = h('button', 'dbg-dis-row');
    btn.type = 'button';
    btn.hidden = true;
    const gutter = h('span', 'dbg-dis-gutter');
    gutter.append(h('span', 'dbg-dot'));
    const addrEl = h('span', 'dbg-dis-addr', '----');
    const pcEl = h('span', 'dbg-dis-pc', 'PC');
    const textEl = h('span', 'dbg-dis-text', '');
    btn.append(gutter, addrEl, pcEl, textEl);
    btn.addEventListener('click', () => {
      const rec = disRows[i];
      if (rec.addr == null || rec.empty) return;
      toggleBreakpoint(rec.addr);
      refreshNow();
    });
    refs.disasm.append(btn);
    disRows.push({ el: btn, addrEl, textEl, addr: null, empty: true, pc: false, bp: false });
  }

  // ---- watchpoint rows are created on demand; palette & OAM rows are static
  const palCells = [];
  for (const [name, base] of [['BG', 0], ['OBJ', 8]]) {
    const col = h('div', 'dbg-pal-col');
    for (let p = 0; p < 8; p++) {
      const row = h('div', 'dbg-pal-row');
      row.append(h('span', 'dbg-pal-label', name + ' ' + p));
      for (let s = 0; s < 4; s++) {
        const idx = (base + p) * 4 + s;
        const sw = h('div', 'dbg-swatch');
        const colEl = h('span', 'dbg-swatch-col');
        const meta = h('span', 'dbg-swatch-meta');
        const hexEl = h('span', 'dbg-swatch-hex', '----');
        const decEl = h('span', 'dbg-swatch-dec', '—');
        meta.append(hexEl, decEl);
        sw.append(colEl, meta);
        row.append(sw);
        palCells[idx] = { col: colEl, hex: hexEl, dec: decEl, label: name + ' ' + p, shade: s, bg: null };
      }
      col.append(row);
    }
    refs['pal-grid'].append(col);
  }

  const oamRows = [];
  for (let i = 0; i < OAM_COUNT; i++) {
    const tr = h('tr', 'dbg-oam-row is-off');
    tr.innerHTML =
      '<td class="dbg-idx">' + hex(i, 2) + '</td>' +
      '<td data-f="y">··</td><td data-f="sy" class="dbg-dim">—</td>' +
      '<td data-f="x">··</td><td data-f="sx" class="dbg-dim">—</td>' +
      '<td data-f="tile">··</td>' +
      '<td><div class="dbg-attr-wrap">' +
        '<span class="dbg-attr-chip" data-a="prio" title="Attribute bit 7: BG/OBJ priority (OBJ: DMG+CGB; BG: CGB)">PRI</span>' +
        '<span class="dbg-attr-chip" data-a="yf" title="Attribute bit 6: Y flip">YF</span>' +
        '<span class="dbg-attr-chip" data-a="xf" title="Attribute bit 5: X flip">XF</span>' +
        '<span class="dbg-attr-chip dbg-attr-pal" data-a="pal" title="Attribute bits 2-0: CGB palette">PAL 0</span>' +
        '<span class="dbg-attr-chip dbg-attr-bank" data-a="bank" title="Attribute bit 3: CGB VRAM bank (0 or 1)">BNK 0</span>' +
      '</div></td>';
    refs['oam-body'].append(tr);
    const cell = (f) => tr.querySelector('[data-f="' + f + '"]');
    const chip = (a) => tr.querySelector('[data-a="' + a + '"]');
    oamRows.push({
      tr,
      y: cell('y'), sy: cell('sy'), x: cell('x'), sx: cell('sx'), tile: cell('tile'),
      prio: chip('prio'), yf: chip('yf'), xf: chip('xf'), pal: chip('pal'), bank: chip('bank'),
    });
  }

  // ------------------------------------------------------ breakpoints / watch
  function normAddr(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? (v & 0xFFFF) : null;
    if (typeof v === 'string') return parseHex(v);
    if (v && typeof v === 'object') {
      for (const k of ['addr', 'address', 'pc', 'at']) {
        if (typeof v[k] === 'number' && Number.isFinite(v[k])) return v[k] & 0xFFFF;
      }
    }
    return null;
  }

  function readBreakpoints() {
    const out = new Set();
    const bp = runtime.breakpoints;
    if (bp && typeof bp.forEach === 'function') {
      bp.forEach((v) => { const n = normAddr(v); if (n != null) out.add(n); });
      return out;
    }
    for (const v of localBps) out.add(v);
    return out;
  }

  function toggleBreakpoint(addr) {
    const a = addr & 0xFFFF;
    if (typeof runtime.toggleBreakpoint === 'function') {
      try { runtime.toggleBreakpoint(a); return; } catch (err) { warnOnce('toggleBreakpoint', err); }
    }
    const bp = runtime.breakpoints;
    if (bp && typeof bp.has === 'function' && typeof bp.add === 'function') {
      if (bp.has(a)) bp.delete(a); else bp.add(a);
      return;
    }
    if (localBps.has(a)) localBps.delete(a); else localBps.add(a);
  }

  function addBreakpoint(addr) {
    const a = addr & 0xFFFF;
    if (readBreakpoints().has(a)) return;
    if (typeof runtime.addBreakpoint === 'function') {
      try { runtime.addBreakpoint(a); return; } catch (err) { warnOnce('addBreakpoint', err); }
    }
    toggleBreakpoint(a);
  }

  function removeBreakpoint(addr) {
    const a = addr & 0xFFFF;
    if (!readBreakpoints().has(a)) return;
    if (typeof runtime.removeBreakpoint === 'function') {
      try { runtime.removeBreakpoint(a); return; } catch (err) { warnOnce('removeBreakpoint', err); }
    }
    toggleBreakpoint(a);
  }

  function wpMap() {
    const m = runtime.watchpoints;
    if (m && typeof m.forEach === 'function' && typeof m.get === 'function' && typeof m.set === 'function') return m;
    return localWatch;
  }

  function wpInfo(raw) {
    let hits = 0, pauseOnHit = true, valueHint = null;
    if (typeof raw === 'number' && Number.isFinite(raw)) hits = raw;
    else if (raw && typeof raw === 'object') {
      for (const k of ['hits', 'hitCount', 'hitsCount', 'count', 'hit']) {
        if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) { hits = raw[k]; break; }
      }
      for (const k of ['pauseOnHit', 'pause', 'breakOnHit', 'pauses', 'stop']) {
        if (typeof raw[k] === 'boolean') { pauseOnHit = raw[k]; break; }
      }
      for (const k of ['value', 'lastValue', 'val', 'last', 'current']) {
        if (typeof raw[k] === 'number' && Number.isFinite(raw[k])) { valueHint = raw[k] & 0xFF; break; }
      }
    }
    return { hits, pauseOnHit, valueHint };
  }

  function readWatchpoints() {
    const out = [];
    wpMap().forEach((raw, key) => {
      let addr = normAddr(key);
      if (addr == null) addr = normAddr(raw);
      if (addr == null) return;
      const info = wpInfo(raw);
      out.push({ addr, hits: info.hits, pauseOnHit: info.pauseOnHit, valueHint: info.valueHint });
    });
    out.sort((a, b) => a.addr - b.addr);
    return out;
  }

  function addWatchpoint(addr) {
    const a = addr & 0xFFFF;
    if (wpMap().has(a)) return;
    if (typeof runtime.addWatchpoint === 'function') {
      try { runtime.addWatchpoint(a); } catch (err) { warnOnce('addWatchpoint', err); }
    }
    if (!wpMap().has(a)) wpMap().set(a, { addr: a, value: 0, hits: 0, pauseOnHit: true });
  }

  function removeWatchpoint(addr) {
    const a = addr & 0xFFFF;
    if (typeof runtime.removeWatchpoint === 'function') {
      try { runtime.removeWatchpoint(a); } catch (err) { warnOnce('removeWatchpoint', err); }
      if (!wpMap().has(a)) return;
    }
    wpMap().delete(a);
  }

  function clearWatchpoints() {
    for (const wp of readWatchpoints()) removeWatchpoint(wp.addr);
    wpSeen.clear();
  }

  // ---------------------------------------------------------- header / status
  // Runtime states: idle | running | paused | rewinding | empty | error.
  // Also tolerates loose payloads ({running:bool}, {paused:bool}, plain strings).
  function stateNameToMode(value) {
    const v = String(value == null ? '' : value).trim().toLowerCase();
    if (!v) return null;
    if (v === 'running' || v === 'run' || v === 'playing' || v === 'play' || v === 'live') return 'running';
    if (v === 'rewinding' || v === 'rewind') return 'rewinding';
    if (v === 'paused' || v === 'pause' || v === 'stopped' || v === 'halted' || v === 'break' || v === 'breakpoint' || v === 'watchpoint' || v === 'step' || v === 'scrub' || v === 'error') return 'paused';
    if (v === 'idle' || v === 'empty' || v === 'ready') return 'idle';
    if (/run|play|resum|live/.test(v)) return 'running';
    if (/rewind/.test(v)) return 'rewinding';
    if (/pause|stop|halt|break|step|error/.test(v)) return 'paused';
    return null;
  }

  function applyMode(next) {
    if (!next) return false;
    const prev = mode;
    if (next !== prev) {
      if (next === 'running' || next === 'idle') { pauseReason = ''; pauseAddr = null; }
      else if (next === 'paused' && prev === 'rewinding') { pauseReason = ''; pauseAddr = null; }
      mode = next;
    }
    return prev !== mode;
  }

  function syncModeFromRuntime() {
    const s = runtime.state;
    if (typeof s !== 'string') return false;
    return applyMode(stateNameToMode(s));
  }

  function parseState(payload) {
    let next = null;
    if (typeof payload === 'boolean') next = payload ? 'running' : 'paused';
    else if (typeof payload === 'string') next = stateNameToMode(payload);
    else if (payload && typeof payload === 'object') {
      if (typeof payload.running === 'boolean') next = payload.running ? 'running' : 'paused';
      else if (typeof payload.paused === 'boolean') next = payload.paused ? 'paused' : 'running';
      else if (typeof payload.state === 'string') next = stateNameToMode(payload.state);
      else if (typeof payload.status === 'string') next = stateNameToMode(payload.status);
      if (next === 'paused') {
        if (payload.reason != null) pauseReason = String(payload.reason);
        if (Number.isFinite(payload.addr)) pauseAddr = payload.addr & 0xFFFF;
        else if (Number.isFinite(payload.pc)) pauseAddr = payload.pc & 0xFFFF;
      }
    }
    return applyMode(next);
  }

  function renderLive(hasRom) {
    const live = refs.live;
    let cls = 'is-idle';
    let text = 'READY';
    let reason = '';
    if (!hasRom) {
      cls = 'is-empty'; text = 'NO CART';
    } else if (mode === 'paused') {
      cls = 'is-paused'; text = 'PAUSED';
      const bits = [];
      if (pauseReason) bits.push(pauseReason.toUpperCase());
      if (pauseAddr != null) bits.push('0x' + hexAddr(pauseAddr));
      reason = bits.join(' · ');
    } else if (mode === 'rewinding') {
      cls = 'is-rewind'; text = 'REWIND';
    } else if (mode === 'running') {
      cls = 'is-live'; text = 'LIVE';
    }
    if (live.dataset.state !== cls) {
      live.dataset.state = cls;
      live.classList.remove('is-idle', 'is-live', 'is-paused', 'is-rewind', 'is-empty');
      live.classList.add(cls);
    }
    setText(refs['live-text'], text);
    setText(refs['live-reason'], reason);
    if (refs['live-reason'].hidden !== !reason) refs['live-reason'].hidden = !reason;
    const title = hasRom ? 'emulator ' + (mode === 'paused' ? 'paused' + (reason ? ' (' + reason + ')' : '') : mode) : 'no cartridge loaded';
    if (live.title !== title) live.title = title;
  }

  // ---------------------------------------------------------- refresh: regs
  function mbcName(v) {
    const n = v >>> 0;
    if (Object.prototype.hasOwnProperty.call(MBC_NAMES, n)) return MBC_NAMES[n];
    return 'TYPE 0x' + hex(n, n > 0xFF ? 4 : 2);
  }

  function refreshRegisters() {
    const r = readRegs();
    const ok = !!r;
    const g = (i) => (ok ? (r[i] >>> 0) : 0);

    const vals = ok ? [
      hex((g(0) >>> 8) & 0xFF), hex(g(0) & 0xFF),
      hex((g(1) >>> 8) & 0xFF), hex(g(1) & 0xFF),
      hex((g(2) >>> 8) & 0xFF), hex(g(2) & 0xFF),
      hex((g(3) >>> 8) & 0xFF), hex(g(3) & 0xFF),
      hex(g(0), 4), hex(g(1), 4), hex(g(2), 4), hex(g(3), 4),
      hex(g(4), 4), hex(g(5), 4),
      g(6) ? 'ON' : 'OFF',
      g(7) ? 'YES' : 'NO',
      g(8) ? '2×' : '1×',
      hex(g(9) & 0xFF),
      (g(10) & 3) + ' · ' + MODE_NAMES[g(10) & 3],
      String(g(15)),
      String(g(16)),
      mbcName(g(17)),
      hex(g(18), 2),
      hex(g(19), 2),
    ] : null;

    for (let i = 0; i < regEls.length; i++) setText(regEls[i].v, vals ? vals[i] : '—');

    const f = ok ? (g(0) & 0xFF) : 0;
    for (const name of Object.keys(flagEls)) {
      const rec = flagEls[name];
      const on = ok && ((f >>> rec.bit) & 1) === 1;
      rec.el.classList.toggle('is-on', on);
      setText(rec.num, ok ? (on ? '1' : '0') : '—');
    }

    for (const grp of bitGroups) {
      const val = ok ? g(grp.ref) : null;
      setText(grp.valEl, val == null ? '—' : '0x' + hex(val & 0xFF, 2));
      for (const chip of grp.chips) {
        chip.el.classList.toggle('is-on', val != null && ((val >>> chip.b) & 1) === 1);
      }
    }

    for (const io of ioEls) {
      const v = peek(io.addr);
      setText(io.v, v == null ? '··' : hex(v, 2));
    }
  }

  // -------------------------------------------------------- refresh: disasm
  function markInvalid(input) {
    if (!input) return;
    input.classList.add('is-invalid');
    input.setAttribute('aria-invalid', 'true');
    const old = invalidTimers.get(input);
    if (old) clearTimeout(old);
    const id = setTimeout(() => {
      invalidTimers.delete(input);
      input.classList.remove('is-invalid');
      input.removeAttribute('aria-invalid');
    }, 900);
    invalidTimers.set(input, id);
  }

  function clearInvalid(input) {
    if (!input) return;
    const old = invalidTimers.get(input);
    if (old) { clearTimeout(old); invalidTimers.delete(input); }
    input.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
  }

  function gotoAddress(addr) {
    followPC = false;
    if (refs.follow) refs.follow.checked = false;
    viewAddr = addr & 0xFFFF;
    refreshNow();
  }

  function buildBpChip(addr) {
    const chip = h('span', 'dbg-bp-chip');
    const a = h('button', 'dbg-bp-addr', hexAddr(addr));
    a.type = 'button';
    a.title = 'Disassemble from 0x' + hexAddr(addr);
    a.setAttribute('aria-label', 'Show 0x' + hexAddr(addr) + ' in disassembly');
    a.addEventListener('click', () => gotoAddress(addr));
    const x = h('button', 'dbg-bp-x', '×');
    x.type = 'button';
    x.title = 'Remove breakpoint';
    x.setAttribute('aria-label', 'Remove breakpoint 0x' + hexAddr(addr));
    x.addEventListener('click', () => {
      removeBreakpoint(addr);
      refreshNow();
    });
    chip.append(a, x);
    return chip;
  }

  function renderBpList(bps) {
    const addrs = Array.from(bps).sort((a, b) => a - b);
    setText(refs['bp-count'], String(addrs.length));
    const sig = addrs.join(',');
    if (sig === bpSig) return;
    bpSig = sig;
    const frag = doc.createDocumentFragment();
    if (!addrs.length) {
      frag.append(h('span', 'dbg-none', 'No breakpoints set.'));
    } else {
      for (const a of addrs) frag.append(buildBpChip(a));
    }
    refs['bp-list'].replaceChildren(frag);
  }

  function flashWpRow(rec) {
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
    rec.tr.classList.remove('is-flash');
    void rec.tr.offsetWidth; // restart the flash animation
    rec.tr.classList.add('is-flash');
    rec.timer = later(() => { rec.timer = 0; rec.tr.classList.remove('is-flash'); }, 760);
  }

  function buildWpRow(addr) {
    const tr = h('tr', 'dbg-wp-row');
    const addrTd = h('td', 'dbg-wp-addr', hexAddr(addr));
    const valTd = h('td', 'dbg-wp-val');
    const val = h('span', 'dbg-wp-value', '··');
    const bin = h('span', 'dbg-bin', '········');
    valTd.append(val, doc.createTextNode(' '), bin);
    const hits = h('td', 'dbg-wp-hits', '0');
    const pauseTd = h('td', 'dbg-wp-pause');
    const pause = h('span', 'dbg-chip dbg-pause-chip', 'PAUSE');
    pauseTd.append(pause);
    const actTd = h('td', 'dbg-wp-act');
    const rm = h('button', 'dbg-icon-btn', '×');
    rm.type = 'button';
    rm.title = 'Remove watchpoint';
    rm.setAttribute('aria-label', 'Remove watchpoint 0x' + hexAddr(addr));
    rm.addEventListener('click', () => {
      removeWatchpoint(addr);
      refreshNow();
    });
    actTd.append(rm);
    tr.append(addrTd, valTd, hits, pauseTd, actTd);
    return { tr, addr: addrTd, val, bin, hits, pause, timer: 0 };
  }

  function renderWatchpoints() {
    const list = readWatchpoints();
    setText(refs['wp-count'], String(list.length));
    const seen = new Set();
    for (const wp of list) {
      seen.add(wp.addr);
      let rec = wpRows.get(wp.addr);
      if (!rec) { rec = buildWpRow(wp.addr); wpRows.set(wp.addr, rec); }
      const peeked = peek(wp.addr);
      const shown = peeked != null ? peeked : (wp.valueHint != null ? wp.valueHint : null);
      setText(rec.val, shown != null ? '0x' + hex(shown, 2) : '··');
      setText(rec.bin, shown != null ? bin8(shown) : '········');
      setText(rec.hits, String(wp.hits));
      rec.hits.classList.toggle('is-hit', wp.hits > 0);
      setText(rec.pause, wp.pauseOnHit ? 'PAUSE' : 'LOG');
      rec.pause.classList.toggle('is-on', wp.pauseOnHit);
      rec.pause.title = wp.pauseOnHit ? 'emulation pauses when this address is hit' : 'logged only; does not pause';
      if (shown != null) {
        const prev = wpSeen.get(wp.addr);
        if (prev !== undefined && prev !== shown) flashWpRow(rec);
        wpSeen.set(wp.addr, shown);
      }
    }
    for (const [addr, rec] of Array.from(wpRows)) {
      if (seen.has(addr)) continue;
      if (rec.timer) clearTimeout(rec.timer);
      rec.tr.remove();
      wpRows.delete(addr);
      wpSeen.delete(addr);
    }
    for (let i = 0; i < list.length; i++) {
      const tr = wpRows.get(list[i].addr).tr;
      if (refs['wp-body'].children[i] !== tr) {
        refs['wp-body'].insertBefore(tr, refs['wp-body'].children[i] || null);
      }
    }
    if (refs['wp-empty'].hidden !== (list.length > 0)) refs['wp-empty'].hidden = list.length > 0;
  }

  function refreshDisasm() {
    const regs = readRegs();
    const pc = regs ? ((regs[5] >>> 0) & 0xFFFF) : null;
    const bps = readBreakpoints();

    if (followPC && pc != null) viewAddr = pc;
    const start = followPC
      ? (pc != null ? pc : (viewAddr != null ? viewAddr : 0))
      : (viewAddr != null ? viewAddr : (pc != null ? pc : 0));

    setText(refs['dis-pc'], pc == null ? '----' : hexAddr(pc));
    setText(refs['dis-mode'], followPC ? 'follow PC' : 'pinned');

    const gotoInput = refs.goto;
    const expected = hexAddr(start);
    if (gotoInput && gotoInput.value.toUpperCase() !== expected) {
      const editing = doc.activeElement === gotoInput;
      // While following PC, do not fight the user's typing; pinned value only changes via gotoAddress().
      if (!editing || !followPC) gotoInput.value = expected;
    }

    const c = coreApi();
    const canDisasm = !!(c && typeof c.disasm === 'function');
    let cur = start;
    let stopped = false;
    let pcMarked = false;

    for (let i = 0; i < disRows.length; i++) {
      const rec = disRows[i];
      if (stopped) {
        rec.addr = null;
        rec.empty = true;
        rec.pc = false;
        rec.bp = false;
        if (!rec.el.hidden) rec.el.hidden = true;
        continue;
      }
      let d = null;
      if (canDisasm) { try { d = c.disasm(cur); } catch (err) { warnOnce('disasm', err); } }
      const hasText = !!(d && typeof d.text === 'string' && d.text.length);
      const len = hasText && Number.isFinite(d.len) ? (d.len | 0) : 0;
      const text = hasText ? d.text : '— disassembly unavailable —';
      const isPc = !pcMarked && pc != null && cur === pc;
      if (isPc) pcMarked = true;
      const hasBp = bps.has(cur);

      rec.addr = cur;
      rec.empty = false;
      rec.pc = isPc;
      rec.bp = hasBp;
      if (rec.el.hidden) rec.el.hidden = false;
      setText(rec.addrEl, hexAddr(cur));
      setText(rec.textEl, text);
      rec.el.classList.toggle('is-pc', isPc);
      rec.el.classList.toggle('has-bp', hasBp);
      rec.el.setAttribute('aria-pressed', hasBp ? 'true' : 'false');
      const label = 'Instruction at 0x' + hexAddr(cur) + (isPc ? ', program counter' : '') + ': ' + text +
        '. Click to ' + (hasBp ? 'clear' : 'set') + ' breakpoint.';
      if (rec.el.getAttribute('aria-label') !== label) rec.el.setAttribute('aria-label', label);
      const title = '0x' + hexAddr(cur) + ' · ' + text + ' · click to ' + (hasBp ? 'clear' : 'set') + ' breakpoint';
      if (rec.el.title !== title) rec.el.title = title;

      if (len >= 1 && len <= 3) {
        cur = (cur + len) & 0xFFFF;
      } else {
        stopped = true;
      }
    }

    renderBpList(bps);
    renderWatchpoints();
  }

  // ---------------------------------------------------------- refresh: vram
  function ctx2d(canvas) {
    try { return canvas.getContext('2d'); } catch (err) { warnOnce('ctx2d', err); return null; }
  }

  function imageFor(key, canvas, w, hh) {
    let img = vram.images[key];
    if (img) return img;
    const ctx = ctx2d(canvas);
    if (!ctx || typeof ctx.createImageData !== 'function') return null;
    img = ctx.createImageData(w, hh);
    vram.images[key] = img;
    return img;
  }

  function drawRaster(canvas, img, pixels, w, hh) {
    if (!img) return false;
    const data = img.data;
    const count = Math.min(pixels.length, w * hh);
    for (let i = 0, o = 0; i < count; i++, o += 4) {
      const v = pixels[i] >>> 0;
      const a = (v >>> 24) & 0xFF;
      data[o] = v & 0xFF;
      data[o + 1] = (v >>> 8) & 0xFF;
      data[o + 2] = (v >>> 16) & 0xFF;
      data[o + 3] = a === 0 ? 255 : a;
    }
    const ctx = ctx2d(canvas);
    if (!ctx) return false;
    ctx.putImageData(img, 0, 0);
    return true;
  }

  function drawUnavailable(canvas, msg) {
    const ctx = ctx2d(canvas);
    if (!ctx) return;
    ctx.fillStyle = '#0c0d0f';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#66655f';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(msg, canvas.width / 2, canvas.height / 2);
  }

  function clearOverlay(canvas) {
    const ctx = ctx2d(canvas);
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function drawBankOverlay(overlay) {
    const ctx = ctx2d(overlay);
    if (!ctx) return;
    const W = overlay.width, H = overlay.height;
    ctx.clearRect(0, 0, W, H);
    if (!vram.grid) return;
    const cell = 8 * OV_SCALE;
    ctx.fillStyle = 'rgba(0,0,0,0.42)';
    for (let x = cell; x < W; x += cell) ctx.fillRect(x, 0, 1, H);
    for (let y = cell; y < H; y += cell) ctx.fillRect(0, y, W, 1);
    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    for (let x = cell; x < W; x += cell) ctx.fillRect(x + 1, 0, 1, H);
    for (let y = cell; y < H; y += cell) ctx.fillRect(0, y + 1, W, 1);
  }

  function drawMapOverlay(scx, scy) {
    const overlay = refs.ovMap;
    const ctx = ctx2d(overlay);
    if (!ctx) return;
    const W = overlay.width, H = overlay.height, S = MAP_OV_SCALE;
    ctx.clearRect(0, 0, W, H);
    if (vram.grid) {
      const cell = 8 * S;
      ctx.fillStyle = 'rgba(0,0,0,0.30)';
      for (let x = cell; x < W; x += cell) ctx.fillRect(x, 0, 1, H);
      for (let y = cell; y < H; y += cell) ctx.fillRect(0, y, W, 1);
    }
    const w = 160 * S, hh = 144 * S;
    for (const dx of [0, -256]) {
      for (const dy of [0, -256]) {
        const x = (scx + dx) * S, y = (scy + dy) * S;
        if (x + w <= 0 || y + hh <= 0 || x >= W || y >= H) continue;
        ctx.fillStyle = 'rgba(255,90,31,0.09)';
        ctx.fillRect(x, y, w, hh);
        ctx.lineWidth = 5;
        ctx.strokeStyle = 'rgba(0,0,0,0.62)';
        ctx.strokeRect(x, y, w, hh);
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ff5a1f';
        ctx.strokeRect(x, y, w, hh);
      }
    }
  }

  function refreshVram() {
    const color = Number.isFinite(runtime.color) ? runtime.color : 0;
    for (const bank of [0, 1]) {
      const canvas = bank === 0 ? refs.cv0 : refs.cv1;
      const overlay = bank === 0 ? refs.ov0 : refs.ov1;
      const key = 'b' + bank;
      const px = callCore('debugVram', bank, color);
      if (px && px.length >= 128 * 192) {
        vram.bad[key] = false;
        const img = imageFor(bank, canvas, 128, 192);
        drawRaster(canvas, img, px, 128, 192);
        drawBankOverlay(overlay);
      } else if (vram.bad[key] !== true) {
        vram.bad[key] = true;
        drawUnavailable(canvas, 'vram unavailable');
        clearOverlay(overlay);
      }
    }

    const mapPx = callCore('debugTilemap', vram.mapSel, color);
    if (mapPx && mapPx.length >= 256 * 256) {
      vram.bad.map = false;
      const img = imageFor('map', refs.cvMap, 256, 256);
      drawRaster(refs.cvMap, img, mapPx, 256, 256);
    } else if (vram.bad.map !== true) {
      vram.bad.map = true;
      drawUnavailable(refs.cvMap, 'tilemap unavailable');
    }

    const scx = peek(0xFF43) ?? 0;
    const scy = peek(0xFF42) ?? 0;
    setText(refs.scx, '0x' + hex(scx, 2) + ' · ' + scx);
    setText(refs.scy, '0x' + hex(scy, 2) + ' · ' + scy);
    setText(refs['vram-mode'], COLOR_NAMES[color] || String(color));
    drawMapOverlay(scx, scy);
  }

  // ------------------------------------------------------- refresh: objects
  function refreshOam() {
    const oam = callCore('debugOam');
    const ok = !!(oam && oam.length >= 160);
    let visible = 0;
    for (let i = 0; i < OAM_COUNT; i++) {
      const rec = oamRows[i];
      if (!ok) {
        setText(rec.y, '··'); setText(rec.sy, '—'); setText(rec.x, '··'); setText(rec.sx, '—'); setText(rec.tile, '··');
        setText(rec.pal, 'PAL —'); setText(rec.bank, 'BNK —');
        rec.tr.classList.remove('is-on');
        rec.tr.classList.add('is-off');
        for (const c of [rec.prio, rec.yf, rec.xf, rec.bank]) c.classList.remove('is-on');
        continue;
      }
      const y = oam[i * 4] & 0xFF;
      const x = oam[i * 4 + 1] & 0xFF;
      const tile = oam[i * 4 + 2] & 0xFF;
      const attr = oam[i * 4 + 3] & 0xFF;
      const on = y >= 1 && y <= 159 && x >= 1 && x <= 167;
      if (on) visible++;
      rec.tr.classList.toggle('is-on', on);
      rec.tr.classList.toggle('is-off', !on);
      setText(rec.y, hex(y, 2));
      setText(rec.sy, String(y - 16));
      setText(rec.x, hex(x, 2));
      setText(rec.sx, String(x - 8));
      setText(rec.tile, hex(tile, 2));
      rec.prio.classList.toggle('is-on', !!(attr & 0x80));
      rec.yf.classList.toggle('is-on', !!(attr & 0x40));
      rec.xf.classList.toggle('is-on', !!(attr & 0x20));
      const bankBit = (attr >> 3) & 1;
      setText(rec.pal, 'PAL ' + (attr & 7));
      setText(rec.bank, 'BNK ' + bankBit);
      rec.bank.classList.toggle('is-on', !!bankBit);
    }
    setText(refs['oam-meta'], ok ? visible + ' on screen' : 'unavailable');
  }

  function setSwatch(rec, bg, hexLabel, decLabel, title) {
    if (rec.bg !== bg) {
      rec.bg = bg;
      rec.col.style.backgroundColor = bg;
    }
    setText(rec.hex, hexLabel);
    setText(rec.dec, decLabel);
    if (rec.col.title !== title) rec.col.title = title;
  }

  // 8-bit channel back to 5-bit (the inverse of r*255/31 rounding).
  function nearest5(v8) { return Math.round((v8 * 31) / 255); }

  function refreshPalettes() {
    // Verified ABI: gb_debug_palettes(state,1,color,out,64) writes 64 packed RGBA u32
    // values (0xAABBGGRR, alpha 255): BG 0..7 x 4 shades, then OBJ 0..7 x 4 shades.
    // Color 0 is raw. We show the RGBA swatch plus its recovered RGB555 code.
    const pal = callCore('debugPalettes', 0);
    const ok = !!(pal && pal.length >= 64);
    // Defensive: if a core build returns 15-bit RGB555 values directly, still decode them.
    let rgb555Direct = false;
    if (ok) {
      rgb555Direct = true;
      for (let i = 0; i < 64; i++) {
        const raw = pal[i] >>> 0;
        if ((raw >>> 24) !== 0 || raw > 0xFFFF) { rgb555Direct = false; break; }
      }
    }
    for (let i = 0; i < 64; i++) {
      const rec = palCells[i];
      if (!ok) {
        setSwatch(rec, '#000000', '----', '—', rec.label + ' shade ' + rec.shade + ': palette unavailable');
        continue;
      }
      const raw = pal[i] >>> 0;
      let r, g, b, code;
      if (rgb555Direct) {
        code = raw & 0x7FFF;
        r = Math.round(((code & 31) * 255) / 31);
        g = Math.round((((code >>> 5) & 31) * 255) / 31);
        b = Math.round((((code >>> 10) & 31) * 255) / 31);
      } else {
        r = raw & 0xFF;
        g = (raw >>> 8) & 0xFF;
        b = (raw >>> 16) & 0xFF;
        code = (nearest5(r) | (nearest5(g) << 5) | (nearest5(b) << 10)) & 0x7FFF;
      }
      const hexLabel = hex(code, 4);
      const decLabel = String(code);
      const bg = 'rgb(' + r + ', ' + g + ', ' + b + ')';
      const title = rec.label + ' shade ' + rec.shade + ': 0x' + hexLabel + ' (' + decLabel + ') → ' + bg;
      setSwatch(rec, bg, hexLabel, decLabel, title);
    }
  }

  function refreshObjects() {
    refreshOam();
    refreshPalettes();
  }

  // ------------------------------------------------------------- paint loop
  function paint() {
    if (destroyed) return;
    const hasRom = romLoaded();
    if (hasRom !== lastHasRom) {
      lastHasRom = hasRom;
      root.classList.toggle('is-empty', !hasRom);
      if (refs.empty.hidden !== hasRom) refs.empty.hidden = hasRom;
      if (refs.body.hidden !== !hasRom) refs.body.hidden = !hasRom;
      if (!hasRom) { mode = 'idle'; pauseReason = ''; pauseAddr = null; }
    }
    renderLive(hasRom);
    if (!hasRom || root.classList.contains('is-folded')) return;
    try {
      if (activeTab === 'regs') refreshRegisters();
      else if (activeTab === 'disasm') refreshDisasm();
      else if (activeTab === 'vram') refreshVram();
      else if (activeTab === 'objects') refreshObjects();
    } catch (err) {
      warnOnce('refresh:' + activeTab, err);
    }
  }

  function schedule() {
    if (destroyed || rafId) return;
    rafId = raf(() => { rafId = 0; paint(); });
  }

  function refreshNow() {
    if (destroyed) return;
    if (rafId) { caf(rafId); rafId = 0; }
    paint();
  }

  // ------------------------------------------------------------------- tabs
  function selectTab(id, { focus = false } = {}) {
    if (!tabEls[id]) return false;
    if (id !== activeTab) {
      activeTab = id;
      for (const t of TABS) {
        const on = t.id === id;
        const tab = tabEls[t.id];
        tab.setAttribute('aria-selected', on ? 'true' : 'false');
        tab.tabIndex = on ? 0 : -1;
        const panel = panelEls[t.id];
        if (panel && panel.hidden === on) panel.hidden = !on;
      }
      refreshNow();
    }
    if (focus && tabEls[id]) tabEls[id].focus();
    return true;
  }

  function setTab(name) {
    const key = String(name == null ? '' : name).trim().toLowerCase();
    const id = TAB_ALIASES[key];
    if (!id) return false;
    return selectTab(id, { focus: false });
  }

  tablistEl.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[role="tab"]') : null;
    if (btn && btn.dataset.tab) selectTab(btn.dataset.tab, { focus: false });
  });

  tablistEl.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep tablist keys scoped to the tabs (never game/transport hotkeys)
    const cur = TABS.findIndex((t) => t.id === activeTab);
    let next = -1;
    if (e.key === 'ArrowRight') next = (cur + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (cur - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TABS.length - 1;
    else return;
    e.preventDefault();
    selectTab(TABS[next].id, { focus: true });
  });

  // ---------------------------------------------------------- register events
  refs.follow.addEventListener('change', () => {
    followPC = !!refs.follow.checked;
    if (!followPC) {
      const regs = readRegs();
      viewAddr = regs ? ((regs[5] >>> 0) & 0xFFFF) : (viewAddr != null ? viewAddr : 0);
    }
    refreshNow();
  });

  function commitGoto() {
    const addr = parseHex(refs.goto.value);
    if (addr == null) { markInvalid(refs.goto); return; }
    clearInvalid(refs.goto);
    gotoAddress(addr);
  }

  refs['goto-go'].addEventListener('click', commitGoto);
  refs.goto.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitGoto(); }
  });
  // Leaving the field snaps its text back to what is actually displayed.
  refs.goto.addEventListener('blur', () => {
    if (destroyed) return;
    if (followPC) {
      const regs = readRegs();
      const pc = regs ? ((regs[5] >>> 0) & 0xFFFF) : (viewAddr != null ? viewAddr : 0);
      viewAddr = pc;
      refs.goto.value = hexAddr(pc);
    } else if (viewAddr != null) {
      refs.goto.value = hexAddr(viewAddr);
    }
  });

  function commitBpInput() {
    const addr = parseHex(refs['bp-input'].value);
    if (addr == null) { markInvalid(refs['bp-input']); return; }
    clearInvalid(refs['bp-input']);
    addBreakpoint(addr);
    refs['bp-input'].value = '';
    refreshNow();
  }

  refs['bp-set'].addEventListener('click', commitBpInput);
  refs['bp-input'].addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitBpInput(); }
  });

  refs['run-until'].addEventListener('click', () => {
    if (typeof runtime.runUntil !== 'function') return;
    try {
      const ret = runtime.runUntil();
      if (ret && typeof ret.catch === 'function') ret.catch((err) => warnOnce('runUntil:reject', err));
    } catch (err) { warnOnce('runUntil', err); }
    schedule();
  });

  refs['step-instr'].addEventListener('click', () => {
    if (typeof runtime.stepInstruction !== 'function') return;
    let ret = null;
    try {
      ret = runtime.stepInstruction();
      if (ret && typeof ret.catch === 'function') ret.catch((err) => warnOnce('stepInstruction:reject', err));
    } catch (err) { warnOnce('stepInstruction', err); }
    // Stepping off a breakpoint/watchpoint is no longer "paused at that hit".
    if (ret != null && mode === 'paused' && (pauseReason === 'breakpoint' || pauseReason === 'watchpoint')) {
      pauseReason = '';
      pauseAddr = null;
    }
    schedule();
  });

  refs['wp-form'].addEventListener('submit', (e) => {
    e.preventDefault();
    const addr = parseHex(refs['wp-input'].value);
    if (addr == null) { markInvalid(refs['wp-input']); return; }
    clearInvalid(refs['wp-input']);
    addWatchpoint(addr);
    refs['wp-input'].value = '';
    refreshNow();
  });

  refs['wp-clear'].addEventListener('click', () => {
    clearWatchpoints();
    refreshNow();
  });

  // ------------------------------------------------------------ vram controls
  function syncVramControls() {
    for (const btn of root.querySelectorAll('.dbg-seg-btn[data-bank]')) {
      btn.setAttribute('aria-pressed', Number(btn.dataset.bank) === vram.focusBank ? 'true' : 'false');
    }
    for (const btn of root.querySelectorAll('.dbg-seg-btn[data-map]')) {
      btn.setAttribute('aria-pressed', Number(btn.dataset.map) === vram.mapSel ? 'true' : 'false');
    }
    for (const fig of root.querySelectorAll('[data-bankframe]')) {
      fig.classList.toggle('is-focus', Number(fig.dataset.bankframe) === vram.focusBank);
    }
    setText(refs['map-name'], vram.mapSel === 1 ? '9C00' : '9800');
    setText(refs['map-range'], vram.mapSel === 1 ? '9C00–9FFF' : '9800–9BFF');
    if (refs.grid.checked !== vram.grid) refs.grid.checked = vram.grid;
  }

  root.querySelector('.dbg-vram-bar').addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button') : null;
    if (!btn) return;
    if (btn.dataset.bank != null) {
      vram.focusBank = btn.dataset.bank === '1' ? 1 : 0;
    } else if (btn.dataset.map != null) {
      vram.mapSel = btn.dataset.map === '1' ? 1 : 0;
    } else {
      return;
    }
    syncVramControls();
    refreshNow();
  });

  refs.grid.addEventListener('change', () => {
    vram.grid = !!refs.grid.checked;
    refreshNow();
  });

  // -------------------------------------------------------------- runtime bus
  function handleDebug() {
    if (!romLoaded()) {
      if (lastHasRom !== false) refreshNow();
      return;
    }
    if (typeof runtime.state === 'string') syncModeFromRuntime();
    else if (mode === 'idle') applyMode('running');
    schedule();
  }

  function handlePause(payload) {
    mode = 'paused';
    pauseReason = '';
    pauseAddr = null;
    if (typeof payload === 'string') {
      pauseReason = payload;
    } else if (payload && typeof payload === 'object') {
      if (payload.reason != null) pauseReason = String(payload.reason);
      if (Number.isFinite(payload.addr)) pauseAddr = payload.addr & 0xFFFF;
      else if (Number.isFinite(payload.pc)) pauseAddr = payload.pc & 0xFFFF;
    }
    refreshNow();
  }

  function handleState(payload) {
    let changed = parseState(payload);
    if (!changed && typeof runtime.state === 'string') changed = syncModeFromRuntime();
    if (changed) refreshNow(); else schedule();
  }

  function handleRom() {
    mode = 'idle';
    pauseReason = '';
    pauseAddr = null;
    followPC = true;
    if (refs.follow) refs.follow.checked = true;
    viewAddr = null;
    bpSig = null;
    if (refs.goto) {
      if (doc.activeElement === refs.goto) refs.goto.blur();
      refs.goto.value = '';
      clearInvalid(refs.goto);
    }
    if (refs['bp-input']) { refs['bp-input'].value = ''; clearInvalid(refs['bp-input']); }
    if (refs['wp-input']) { refs['wp-input'].value = ''; clearInvalid(refs['wp-input']); }
    wpSeen.clear();
    // Breakpoints are rom-specific: clear them. Watchpoints stay.
    for (const a of readBreakpoints()) removeBreakpoint(a);
    localBps.clear();
    for (const rec of wpRows.values()) {
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
      rec.tr.classList.remove('is-flash');
    }
    lastHasRom = null;
    refreshNow();
    schedule();
  }

  function handleRewind() {
    const changed = typeof runtime.state === 'string' ? syncModeFromRuntime() : false;
    if (changed) refreshNow(); else schedule();
  }

  function subscribe(evt, fn) {
    if (typeof runtime.on !== 'function') return;
    try {
      const ret = runtime.on(evt, fn);
      if (typeof ret === 'function') { unsubs.push(ret); return; }
    } catch (err) { warnOnce('on:' + evt, err); return; }
    if (typeof runtime.off === 'function') unsubs.push(() => { try { runtime.off(evt, fn); } catch { /* ignore */ } });
  }

  subscribe('debug', handleDebug);
  subscribe('pause', handlePause);
  subscribe('state', handleState);
  subscribe('rom', handleRom);
  subscribe('rewind', handleRewind);

  // --------------------------------------------------------------------- init
  syncVramControls();
  paint();

  return {
    refresh: refreshNow,
    setTab,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId) { caf(rafId); rafId = 0; }
      for (const id of timers) clearTimeout(id);
      timers.clear();
      for (const id of invalidTimers.values()) clearTimeout(id);
      invalidTimers.clear();
      for (const rec of wpRows.values()) if (rec.timer) clearTimeout(rec.timer);
      for (const fn of unsubs) { try { fn(); } catch { /* ignore */ } }
      unsubs.length = 0;
      if (root.parentNode) root.remove();
    },
  };
}
return { createDebugger };
})();

/* ---- controls.js — hardware input + APU mixer/scope ---- */
const { createControls } = (() => {
// controls.js — fragment 05: hardware input (keyboard + tactile multi-touch)
// and the APU output panel (scope, volume, master mute, channel mask, legend).
//
// export createControls({ mount, runtime }) -> { audio, audioAvailable,
//   getMuteMask(), getVolume(), refresh(), destroy() }
//
// runtime is the shell's emulator facade. Every call is optional-guarded so a
// partially wired runtime never breaks input:
//   runtime.setButton(name, down)        name: up|down|left|right|a|b|select|start
//   runtime.toggle()                     play / pause
//   runtime.rewindStart() / rewindStop() hold-to-rewind
//   runtime.setMuteMask(mask)            bit0 CH1, bit1 CH2, bit2 CH3, bit3 CH4 (1 = muted)
//   runtime.setVolume(v)                 0..1
//   runtime.volume, runtime.muteMask     read back by refresh()
//
// audio comes from the peer module ./audio-worklet.js:
//   createAudio(scopeCanvas) -> { resume(), push(), flush(), setVolume(v),
//                                 setMuted(b), destroy() }   (synchronous)

const BUTTON_NAMES = ['up', 'down', 'left', 'right', 'a', 'b', 'select', 'start'];

const CHANNELS = [
  { bit: 0, name: 'CH1', sub: 'SQ1', label: 'CH1 square 1' },
  { bit: 1, name: 'CH2', sub: 'SQ2', label: 'CH2 square 2' },
  { bit: 2, name: 'CH3', sub: 'WAV', label: 'CH3 wave' },
  { bit: 3, name: 'CH4', sub: 'NOISE', label: 'CH4 noise' },
];

const CODE_TO_BUTTON = {
  ArrowUp: 'up', KeyW: 'up',
  ArrowDown: 'down', KeyS: 'down',
  ArrowLeft: 'left', KeyA: 'left',
  ArrowRight: 'right', KeyD: 'right',
  KeyZ: 'a',
  KeyX: 'b',
  Enter: 'start', NumpadEnter: 'start',
  ShiftLeft: 'select', ShiftRight: 'select',
};

const KEY_TO_BUTTON = {
  arrowup: 'up', w: 'up',
  arrowdown: 'down', s: 'down',
  arrowleft: 'left', a: 'left',
  arrowright: 'right', d: 'right',
  z: 'a',
  x: 'b',
  enter: 'start',
  shift: 'select',
};

const CODE_TO_ACTION = { Space: 'pause', KeyR: 'rewind' };
const KEY_TO_ACTION = { ' ': 'pause', spacebar: 'pause', r: 'rewind' };

const MUTE_MASK_ALL = 0x0f;

let instanceSeq = 0;

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function readNumber(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Resolve a keyboard event to a mapped control. `id` identifies the physical
// key so that W and ArrowUp hold independent sources for the same button.
function resolveKey(event) {
  const code = event.code || '';
  const key = event.key || '';
  const lower = key.toLowerCase();

  const action = CODE_TO_ACTION[code] || KEY_TO_ACTION[lower];
  if (action) return { kind: action, id: code || lower };

  const name = CODE_TO_BUTTON[code] || KEY_TO_BUTTON[lower];
  if (name) return { kind: 'button', name, id: code || lower };

  return null;
}

// Native controls keep their keys. A keydown whose target or focused element
// is an interactive control must never become an emulator button or transport
// action: Enter/Space activate it and arrows/Home/End belong to it.
const CONTROL_SELECTOR = [
  'input', 'textarea', 'select', 'button', 'a[href]', 'summary',
  '[role="tab"]', '[role="slider"]', '[role="button"]', '[role="switch"]',
  '[role="checkbox"]', '[role="radio"]', '[role="menuitem"]', '[role="option"]',
  '[role="tabpanel"]',
].join(',');

function isControlElement(node) {
  if (!node || node.nodeType !== 1) return false;
  if (node.isContentEditable) return true;
  if (typeof node.closest === 'function') {
    if (node.closest(CONTROL_SELECTOR)) return true;
    const editable = node.closest('[contenteditable]');
    if (editable) {
      const value = (editable.getAttribute('contenteditable') || '').toLowerCase();
      return value !== 'false';
    }
  }
  return false;
}

function isEditableTarget(target) {
  const active = (target && target.ownerDocument && target.ownerDocument.activeElement) ||
    (typeof document !== 'undefined' ? document.activeElement : null);
  return isControlElement(target) || isControlElement(active);
}

function buildPanelHtml(uid) {
  const chips = CHANNELS.map(
    (ch) =>
      `<button type="button" class="ap-chip" data-ch="${ch.bit}" aria-pressed="true" aria-label="${ch.label}">` +
      `<span class="ap-led" aria-hidden="true"></span>` +
      `<span class="ap-chip-name">${ch.name}</span>` +
      `<span class="ap-chip-sub">${ch.sub}</span>` +
      `</button>`,
  ).join('');

  return `
  <div class="ap">
    <header class="ap-head">
      <h2 class="ap-title">OUTPUT / APU</h2>
      <span class="ap-status"><span class="ap-strip-led" aria-hidden="true"></span><span class="ap-status-text">STEREO · 44.1 kHz</span></span>
    </header>
    <div class="ap-scope">
      <canvas class="scope-canvas" width="640" height="96" role="img" aria-label="Stereo output scope"></canvas>
    </div>
    <div class="ap-row ap-vol">
      <label class="ap-label" for="${uid}-vol">LEVEL</label>
      <input class="ap-slider" id="${uid}-vol" type="range" min="0" max="100" step="1" value="80" style="--vol:80%" aria-label="Output volume">
      <output class="ap-readout" for="${uid}-vol">80</output>
      <button type="button" class="ap-mute" aria-pressed="false" aria-label="Mute output"><span class="ap-led" aria-hidden="true"></span><span class="ap-mute-label">MUTE</span></button>
    </div>
    <div class="ap-row ap-channels" role="group" aria-label="APU channel mute">
      <span class="ap-label">CH</span>
      <div class="ap-chips">${chips}</div>
    </div>
    <div class="ap-error" role="status" hidden><span class="ap-error-dot" aria-hidden="true"></span>audio unavailable</div>
    <footer class="ap-foot">
      <div class="ap-legend" aria-label="Keyboard controls">
        <span class="ap-legend-item"><kbd>&larr;&uarr;&darr;&rarr;</kbd>/<kbd>WASD</kbd> move</span><span class="ap-sep" aria-hidden="true">·</span>
        <span class="ap-legend-item"><kbd>Z</kbd> A</span><span class="ap-sep" aria-hidden="true">·</span>
        <span class="ap-legend-item"><kbd>X</kbd> B</span><span class="ap-sep" aria-hidden="true">·</span>
        <span class="ap-legend-item"><kbd>Enter</kbd> start</span><span class="ap-sep" aria-hidden="true">·</span>
        <span class="ap-legend-item"><kbd>Shift</kbd> select</span><span class="ap-sep" aria-hidden="true">·</span>
        <span class="ap-legend-item"><kbd>R</kbd> hold rewind</span><span class="ap-sep" aria-hidden="true">·</span>
        <span class="ap-legend-item"><kbd>Space</kbd> pause</span>
      </div>
    </footer>
  </div>`;
}

function createControls({ mount, runtime } = {}) {
  if (!mount || mount.nodeType !== 1) {
    throw new Error('createControls: mount element is required');
  }

  const rt = runtime || {};
  const doc = mount.ownerDocument || document;
  const win = doc.defaultView || window;
  const nav = win.navigator || (typeof navigator !== 'undefined' ? navigator : null);
  const uid = `ap${++instanceSeq}`;
  const ac = new AbortController();
  const { signal } = ac;

  let destroyed = false;

  // ---------------------------------------------------------------- runtime
  function callRuntime(method, ...args) {
    const fn = rt[method];
    if (typeof fn !== 'function') return undefined;
    try {
      return fn.apply(rt, args);
    } catch (err) {
      console.warn(`[controls] runtime.${method} failed`, err);
      return undefined;
    }
  }

  // ------------------------------------------------------------------ audio
  function silentAudio() {
    return {
      available: false,
      resume: () => Promise.resolve(),
      push() {},
      flush() {},
      setVolume() {},
      setMuted() {},
      destroy() {},
    };
  }

  let audio = null;
  let audioFailed = false;

  function callAudio(method, ...args) {
    if (!audio) return undefined;
    const fn = audio[method];
    if (typeof fn !== 'function') return undefined;
    try {
      return fn.apply(audio, args);
    } catch (err) {
      console.warn(`[controls] audio.${method} failed`, err);
      return undefined;
    }
  }

  let unlocked = false;
  function unlockAudio() {
    if (unlocked || audioFailed) return;
    unlocked = true;
    try {
      callAudio('flush'); // drop any pre-gesture backlog so playback starts from now
      const pending = audio.resume?.();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch (err) {
      console.warn('[controls] audio.resume failed', err);
    }
  }

  // -------------------------------------------------------------------- DOM
  mount.innerHTML = buildPanelHtml(uid);

  const els = {
    canvas: mount.querySelector('.scope-canvas'),
    slider: mount.querySelector('.ap-slider'),
    readout: mount.querySelector('.ap-readout'),
    mute: mount.querySelector('.ap-mute'),
    chips: Array.from(mount.querySelectorAll('.ap-chip')),
    error: mount.querySelector('.ap-error'),
    statusText: mount.querySelector('.ap-status-text'),
    stripLed: mount.querySelector('.ap-strip-led'),
  };

  try {
    audio = createAudio(els.canvas);
    if (!audio || typeof audio !== 'object') throw new Error('createAudio returned no audio object');
  } catch (err) {
    audioFailed = true;
    audio = silentAudio();
    console.warn('[controls] audio unavailable:', err);
  }

  if (audioFailed) {
    if (els.error) els.error.hidden = false;
    if (els.statusText) els.statusText.textContent = 'NO AUDIO';
    if (els.stripLed) els.stripLed.classList.add('is-off');
  }

  // ------------------------------------------------------------------ state
  let volume = 0.8;
  let muted = false;
  let muteMask = 0;

  // -------------------------------------------------------- button visuals
  function btnNodes(name) {
    let nodes = doc.querySelectorAll(`#console [data-btn="${name}"], #dpad [data-btn="${name}"]`);
    if (!nodes.length) {
      // tolerate shells that do not wrap their controls in #console / #dpad
      nodes = doc.querySelectorAll(`[data-btn="${name}"]`);
    }
    return Array.from(nodes);
  }

  function setNodeDown(node, down) {
    if (!node) return;
    if (node.classList.contains('is-down') !== down) node.classList.toggle('is-down', down);
  }

  // --------------------------------------------------- pressed-key tracking
  // held[button] = Set of sources ("kb:KeyZ", "kb:ArrowUp", "ptr:12").
  // Sources only add/remove; the runtime and .is-down reflect the union, so
  // holding Z and touching the on-screen A never cancels each other.
  const held = new Map(BUTTON_NAMES.map((name) => [name, new Set()]));
  const sent = new Map(BUTTON_NAMES.map((name) => [name, false]));
  const keySources = new Map(); // physical key id -> button name
  const rewindHeld = new Set(); // "kb:KeyR", "ptr:3"
  const pauseHeld = new Set(); // physical key ids that own a Space press
  const pointerMap = new Map(); // pointerId -> { name, btn, kind }
  const pulseTimers = new Set();

  function haptic() {
    try {
      if (nav && typeof nav.vibrate === 'function') nav.vibrate(4);
    } catch {
      /* haptics are best effort */
    }
  }

  function paintButton(name) {
    const down = held.get(name).size > 0;
    for (const node of btnNodes(name)) setNodeDown(node, down);
  }

  function syncButton(name) {
    const down = held.get(name).size > 0;
    paintButton(name);
    if (sent.get(name) === down) return;
    sent.set(name, down);
    if (down) haptic();
    callRuntime('setButton', name, down);
  }

  function addHeld(name, source) {
    const set = held.get(name);
    if (!set || set.has(source)) return;
    set.add(source);
    syncButton(name);
  }

  function removeHeld(name, source) {
    const set = held.get(name);
    if (!set || !set.delete(source)) return;
    syncButton(name);
  }

  function paintSpecial(name, down) {
    for (const node of btnNodes(name)) setNodeDown(node, down);
  }

  function addRewind(source) {
    if (rewindHeld.has(source)) return;
    const wasIdle = rewindHeld.size === 0;
    rewindHeld.add(source);
    paintSpecial('rewind', true);
    if (wasIdle) {
      haptic();
      callRuntime('rewindStart');
    }
  }

  function removeRewind(source) {
    if (!rewindHeld.delete(source)) return;
    if (rewindHeld.size === 0) {
      callRuntime('rewindStop');
      paintSpecial('rewind', false);
    }
  }

  function isPointerOnPause(node) {
    for (const rec of pointerMap.values()) {
      if (rec.kind === 'pause' && rec.btn === node) return true;
    }
    return false;
  }

  function pulsePauseButton() {
    const nodes = btnNodes('pause');
    if (!nodes.length) return;
    for (const node of nodes) setNodeDown(node, true);
    const timer = win.setTimeout(() => {
      pulseTimers.delete(timer);
      if (destroyed) return;
      for (const node of nodes) {
        if (!isPointerOnPause(node)) setNodeDown(node, false);
      }
    }, 140);
    pulseTimers.add(timer);
  }

  // ------------------------------------------------------------ keyboard
  function onKeyDown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.isComposing) return;
    if (isEditableTarget(event.target)) return;

    const hit = resolveKey(event);
    if (!hit) return;
    event.preventDefault();

    if (hit.kind === 'pause') {
      if (event.repeat || pauseHeld.has(hit.id)) return;
      pauseHeld.add(hit.id);
      pulsePauseButton();
      callRuntime('toggle');
      return;
    }

    if (hit.kind === 'rewind') {
      if (event.repeat) return;
      addRewind(`kb:${hit.id}`);
      return;
    }

    if (event.repeat || keySources.has(hit.id)) return;
    keySources.set(hit.id, hit.name);
    addHeld(hit.name, `kb:${hit.id}`);
  }

  function onKeyUp(event) {
    const hit = resolveKey(event);
    if (!hit) return;

    if (hit.kind === 'pause') {
      if (!pauseHeld.delete(hit.id)) return;
      event.preventDefault();
      return;
    }

    if (hit.kind === 'rewind') {
      const source = `kb:${hit.id}`;
      if (!rewindHeld.has(source)) return;
      event.preventDefault();
      removeRewind(source);
      return;
    }

    const id = hit.id;
    const name = keySources.get(id);
    if (name === undefined) return; // not a press we own; leave native handling alone
    event.preventDefault();
    keySources.delete(id);
    removeHeld(name, `kb:${id}`);
  }

  // -------------------------------------------------------------- pointers
  function releasePointer(pointerId, releaseCapture = true) {
    const rec = pointerMap.get(pointerId);
    if (!rec) return;
    pointerMap.delete(pointerId);
    if (releaseCapture && rec.btn) {
      try {
        if (rec.btn.hasPointerCapture?.(pointerId)) rec.btn.releasePointerCapture(pointerId);
      } catch {
        /* capture may already be gone */
      }
    }
    if (rec.kind === 'rewind') removeRewind(`ptr:${pointerId}`);
    else if (rec.kind === 'pause') {
      if (!isPointerOnPause(rec.btn)) setNodeDown(rec.btn, false);
    } else removeHeld(rec.name, `ptr:${pointerId}`);
  }

  function onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    const btn = target.closest('[data-btn]');
    if (!btn || !btn.closest('#console, #dpad')) return;

    const name = btn.getAttribute('data-btn');
    const known = BUTTON_NAMES.includes(name);
    if (!known && name !== 'rewind' && name !== 'pause') return;

    event.preventDefault(); // no text selection, no synthetic mouse / scroll
    if (pointerMap.has(event.pointerId)) releasePointer(event.pointerId);
    try {
      btn.setPointerCapture(event.pointerId);
    } catch {
      /* synthetic or already-released pointer: window pointerup still covers us */
    }

    const kind = known ? 'button' : name;
    pointerMap.set(event.pointerId, { name, btn, kind });

    if (kind === 'rewind') {
      addRewind(`ptr:${event.pointerId}`);
    } else if (kind === 'pause') {
      setNodeDown(btn, true);
      haptic();
      callRuntime('toggle');
    } else {
      addHeld(name, `ptr:${event.pointerId}`);
    }
  }

  function onPointerRelease(event) {
    releasePointer(event.pointerId);
  }

  function onPointerLeave(event) {
    const rec = pointerMap.get(event.pointerId);
    if (!rec) return;
    let captured = false;
    try {
      captured = !!rec.btn?.hasPointerCapture?.(event.pointerId);
    } catch {
      captured = false;
    }
    if (!captured) releasePointer(event.pointerId, false);
  }

  function onContextMenu(event) {
    const target = event.target;
    if (!target || typeof target.closest !== 'function') return;
    if (target.closest('#console [data-btn], #dpad [data-btn]')) event.preventDefault();
  }

  // Pointer clicks focus buttons/tabs/switches; blur them so the next key press drives the
  // emulator instead of being scoped to the clicked control. Text fields and the timeline
  // scrubber keep focus. Keyboard activation (no pointerup) is untouched.
  function isPointerBlurControl(el) {
    if (!el || el.nodeType !== 1 || el === doc.body) return false;
    if (el.isContentEditable) return false;
    if (el.matches('[role="slider"], textarea, select')) return false;
    if (el.tagName === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return t === 'checkbox' || t === 'radio' || t === 'range' || t === 'file' ||
        t === 'button' || t === 'submit' || t === 'reset';
    }
    return el.matches('button, a[href], summary, [role="tab"], [role="tabpanel"], [role="button"], [role="switch"], [role="checkbox"], [role="radio"]');
  }
  function blurPointerControl(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const active = doc.activeElement;
    if (active && isPointerBlurControl(active)) {
      try { active.blur(); } catch { /* ignore */ }
    }
    const label = event.target && event.target.closest ? event.target.closest('label') : null;
    const ctl = label && label.control;
    if (ctl && isPointerBlurControl(ctl)) {
      win.setTimeout(() => { try { ctl.blur(); } catch { /* ignore */ } }, 0);
    }
  }

  function releaseAll() {
    for (const [id, name] of Array.from(keySources)) {
      keySources.delete(id);
      removeHeld(name, `kb:${id}`);
    }
    pauseHeld.clear();
    for (const pointerId of Array.from(pointerMap.keys())) releasePointer(pointerId);
    for (const source of Array.from(rewindHeld)) removeRewind(source);
    for (const node of doc.querySelectorAll('#console [data-btn="pause"].is-down, #dpad [data-btn="pause"].is-down')) {
      setNodeDown(node, false);
    }
  }

  // ------------------------------------------------------- panel controls
  function setVolumeValue(value, pushRuntime) {
    volume = clamp01(value);
    const pct = Math.round(volume * 100);
    if (els.slider) {
      const next = String(pct);
      if (els.slider.value !== next) els.slider.value = next;
      els.slider.style.setProperty('--vol', `${pct}%`);
      els.slider.setAttribute('aria-valuetext', `${pct}%`);
    }
    if (els.readout) els.readout.textContent = String(pct);
    callAudio('setVolume', volume);
    if (pushRuntime) callRuntime('setVolume', volume);
  }

  function setMuted(next) {
    muted = !!next;
    callAudio('setMuted', muted);
    if (els.mute) {
      els.mute.setAttribute('aria-pressed', String(muted));
      els.mute.classList.toggle('is-on', muted);
    }
  }

  function syncChips() {
    for (const chip of els.chips) {
      const bit = 1 << Number(chip.dataset.ch);
      const on = (muteMask & bit) === 0;
      chip.setAttribute('aria-pressed', String(on));
      chip.classList.toggle('is-off', !on);
    }
  }

  function toggleChannel(index) {
    const bit = 1 << index;
    muteMask = (muteMask & bit ? muteMask & ~bit : muteMask | bit) & MUTE_MASK_ALL;
    syncChips();
    callRuntime('setMuteMask', muteMask);
  }

  function onSliderInput() {
    if (!els.slider) return;
    setVolumeValue(Number(els.slider.value) / 100, true);
  }

  function onMuteClick() {
    setMuted(!muted);
  }

  function onChipClick(event) {
    const chip = event.currentTarget;
    toggleChannel(Number(chip.dataset.ch));
  }

  function onChipDown() {
    haptic();
  }

  // --------------------------------------------------------------- wiring
  win.addEventListener('keydown', unlockAudio, { capture: true, signal });
  win.addEventListener('pointerdown', unlockAudio, { capture: true, signal });
  win.addEventListener('keydown', onKeyDown, { signal });
  win.addEventListener('keyup', onKeyUp, { signal });
  win.addEventListener('pointerup', onPointerRelease, { signal });
  win.addEventListener('pointerup', blurPointerControl, { signal });
  win.addEventListener('pointercancel', onPointerRelease, { signal });
  win.addEventListener('lostpointercapture', onPointerRelease, { signal });
  doc.addEventListener('pointerdown', onPointerDown, { passive: false, signal });
  doc.addEventListener('pointerleave', onPointerLeave, { capture: true, signal });
  doc.addEventListener('contextmenu', onContextMenu, { signal });

  win.addEventListener('blur', releaseAll, { signal });
  win.addEventListener('pagehide', releaseAll, { signal });
  doc.addEventListener(
    'visibilitychange',
    () => {
      if (doc.visibilityState === 'hidden') {
        releaseAll();
        callAudio('flush');
      }
    },
    { signal },
  );

  if (els.slider) els.slider.addEventListener('input', onSliderInput, { signal });
  if (els.mute) els.mute.addEventListener('click', onMuteClick, { signal });
  if (els.mute) els.mute.addEventListener('pointerdown', onChipDown, { signal });
  for (const chip of els.chips) {
    chip.addEventListener('click', onChipClick, { signal });
    chip.addEventListener('pointerdown', onChipDown, { signal });
  }

  // ---------------------------------------------------------------- init
  muteMask = (readNumber(rt.muteMask, 0) | 0) & MUTE_MASK_ALL;
  syncChips();
  setMuted(false);
  setVolumeValue(clamp01(readNumber(rt.volume, 0.8)), false);
  callRuntime('setMuteMask', muteMask);

  // ------------------------------------------------------------ public API
  function refresh() {
    if (destroyed) return;
    const nextVolume = clamp01(readNumber(rt.volume, volume));
    setVolumeValue(nextVolume, false);
    callAudio('setMuted', muted);
    muteMask = (readNumber(rt.muteMask, muteMask) | 0) & MUTE_MASK_ALL;
    syncChips();
    for (const name of BUTTON_NAMES) paintButton(name);
    paintSpecial('rewind', rewindHeld.size > 0);
  }

  function getMuteMask() {
    return muteMask & MUTE_MASK_ALL;
  }

  function getVolume() {
    return volume;
  }

  function destroy() {
    if (destroyed) return;
    releaseAll();
    destroyed = true;
    ac.abort();
    for (const timer of pulseTimers) win.clearTimeout(timer);
    pulseTimers.clear();
    for (const name of BUTTON_NAMES) {
      held.get(name).clear();
      paintButton(name);
      if (sent.get(name)) {
        sent.set(name, false);
        callRuntime('setButton', name, false);
      }
    }
    paintSpecial('rewind', false);
    paintSpecial('pause', false);
    callAudio('destroy');
    mount.replaceChildren();
  }

  return {
    audio,
    get audioAvailable() {
      return !audioFailed;
    },
    getMuteMask,
    getVolume,
    refresh,
    destroy,
  };
}
return { createControls };
})();

/* ---- rom.js — cartridge loading + SRAM persistence ---- */
const { createRomPanel } = (() => {
// Fragment 06 — cartridge loading + SRAM persistence
// Exports: createRomPanel({ mount, runtime, autoLoad = true }) ->
//   { loadUrl(url, label), loadBytes(uint8, name), destroy(), save(), exportSav() }
// Talks to the emulator only through the runtime facade described on board key
// w6/interface (runtime.core.sramExport/sramImport, runtime.loadRom, runtime.on,
// runtime.hasRom, runtime.romName, runtime.state).

const STORAGE_PREFIX = 'tetrachromatic:sav:';
const MIN_ROM_BYTES = 0x150; // 336 bytes: smallest plausible cartridge header
const MAX_ROM_BYTES = 8 * 1024 * 1024;
const MAX_SRAM_BYTES = 131072;
const AUTOSAVE_MS = 4000;
const STATUS_EVENT = 'rom-status';

const PRESETS = [
  {
    id: 'kits-way-home',
    label: "Kit's Way Home",
    file: 'kits-way-home.gbc',
    url: '../../roms/kits-way-home.gbc',
  },
  {
    id: 'signal-lost',
    label: 'Signal Lost',
    file: 'signal-lost.gb',
    url: '../../roms/signal-lost.gb',
  },
];

const CART_TYPES = {
  0x00: 'ROM ONLY',
  0x01: 'MBC1',
  0x02: 'MBC1+RAM',
  0x03: 'MBC1+RAM+BATTERY',
  0x05: 'MBC2',
  0x06: 'MBC2+BATTERY',
  0x08: 'ROM+RAM',
  0x09: 'ROM+RAM+BATTERY',
  0x0b: 'MMM01',
  0x0c: 'MMM01+RAM',
  0x0d: 'MMM01+RAM+BATTERY',
  0x0f: 'MBC3+TIMER+BATTERY',
  0x10: 'MBC3+TIMER+RAM+BATTERY',
  0x11: 'MBC3',
  0x12: 'MBC3+RAM',
  0x13: 'MBC3+RAM+BATTERY',
  0x19: 'MBC5',
  0x1a: 'MBC5+RAM',
  0x1b: 'MBC5+RAM+BATTERY',
  0x1c: 'MBC5+RUMBLE',
  0x1d: 'MBC5+RUMBLE+RAM',
  0x1e: 'MBC5+RUMBLE+RAM+BATTERY',
  0x20: 'MBC6',
  0x22: 'MBC7+SENSOR+RAM+BATTERY',
  0xfc: 'POCKET CAMERA',
  0xfd: 'BANDAI TAMA5',
  0xfe: 'HUC3',
  0xff: 'HUC1+RAM+BATTERY',
};

const DATASET_KEYS = [
  'romState',
  'romName',
  'romSlug',
  'romHash',
  'romSize',
  'romPreset',
  'romSaved',
  'sramSize',
  'sramUsed',
  'loading',
  'romError',
];

const TEMPLATE = `
<div class="rom-shell">
  <header class="rom-head">
    <div class="rom-heading">
      <span class="rom-kicker"><span class="rom-kicker-mark" aria-hidden="true"></span>Cartridge</span>
      <h2 class="rom-title">ROM &amp; saves</h2>
    </div>
    <span class="rom-badge" data-badge="empty">no cartridge</span>
  </header>

  <div class="rom-cart" data-cart="empty">
    <span class="rom-spine" aria-hidden="true"></span>
    <div class="rom-label">
      <div class="rom-label-top">
        <span class="rom-cart-name">No cartridge inserted</span>
        <span class="rom-format-chip" data-format hidden></span>
      </div>
      <div class="rom-cart-file" data-file>pick a cartridge or drop a ROM</div>
      <dl class="rom-specs">
        <div class="rom-spec"><dt>Size</dt><dd data-spec="size">—</dd></div>
        <div class="rom-spec"><dt>Mapper</dt><dd data-spec="mapper">—</dd></div>
        <div class="rom-spec"><dt>Hash</dt><dd data-spec="hash">—</dd></div>
        <div class="rom-spec"><dt>Cart RAM</dt><dd data-spec="sram">—</dd></div>
      </dl>
    </div>
  </div>

  <div class="rom-presets" role="group" aria-label="Built-in cartridges">
    <button type="button" class="rom-pill" data-preset="kits-way-home" aria-pressed="false">
      <span class="rom-pill-led" aria-hidden="true"></span>
      <span class="rom-pill-text">
        <span class="rom-pill-name">Kit's Way Home</span>
        <span class="rom-pill-meta">GBC · 128 KiB</span>
      </span>
    </button>
    <button type="button" class="rom-pill" data-preset="signal-lost" aria-pressed="false">
      <span class="rom-pill-led" aria-hidden="true"></span>
      <span class="rom-pill-text">
        <span class="rom-pill-name">Signal Lost</span>
        <span class="rom-pill-meta">GBC · 128 KiB</span>
      </span>
    </button>
  </div>

  <div class="rom-actions">
    <button type="button" class="rom-btn rom-btn-primary" data-act="load">Load ROM…</button>
    <button type="button" class="rom-btn" data-act="import">Import .sav</button>
    <button type="button" class="rom-btn" data-act="export">Export .sav</button>
    <button type="button" class="rom-btn" data-act="save">Save now</button>
  </div>

  <div class="rom-ram">
    <div class="rom-ram-head">
      <span class="rom-ram-label">SRAM</span>
      <span class="rom-ram-read" data-sram-read>—</span>
      <span class="rom-saved" data-saved="no">not saved</span>
    </div>
    <div class="rom-ram-track" aria-hidden="true"><span class="rom-ram-fill" data-sram-fill></span></div>
  </div>

  <footer class="rom-foot">
    <p class="rom-status" role="status" aria-live="polite" data-tone="idle">booting cartridge slot…</p>
    <p class="rom-error" role="alert" hidden></p>
  </footer>

  <input type="file" class="rom-input" data-input="rom" accept=".gb,.gbc,.rom,application/octet-stream" hidden>
  <input type="file" class="rom-input" data-input="sav" accept=".sav,.bin" hidden>
</div>`;

const VEIL_TEMPLATE = `
<div class="drop-veil-card">
  <span class="drop-veil-kicker">Chromatic · cartridge slot</span>
  <strong class="drop-veil-title">Drop cartridge</strong>
  <span class="drop-veil-sub">.gb .gbc · or .sav</span>
</div>`;

/* ---------- pure helpers ---------- */

function now() {
  return Date.now();
}

function clockString(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function hex8(n) {
  return (n >>> 0).toString(16).padStart(8, '0');
}

function basename(path) {
  let s = String(path || '');
  const q = s.search(/[?#]/);
  if (q >= 0) s = s.slice(0, q);
  s = s.split(/[\\/]/).pop() || '';
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function stripExt(name) {
  return basename(name).replace(/\.[a-z0-9]{1,5}$/i, '') || 'cartridge';
}

function slugify(name) {
  const base = stripExt(name);
  return base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'cartridge';
}

function compact(name) {
  return stripExt(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sanitizeName(name) {
  const b = basename(name).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (b || 'cartridge.gb').slice(0, 120);
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const trim = (s) => s.replace(/\.0$/, '');
  if (n >= 1048576) return `${trim((n / 1048576).toFixed(n % 1048576 === 0 ? 0 : 1))} MiB`;
  if (n >= 1024) return `${trim((n / 1024).toFixed(n % 1024 === 0 ? 0 : 1))} KiB`;
  return `${n} B`;
}

function countNonZero(bytes) {
  let n = 0;
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) n++;
  return n;
}

function toBase64(bytes) {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  return btoa(bin);
}

function fromBase64(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function storageGet(key) {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return null;
    return ls.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    const ls = globalThis.localStorage;
    if (!ls) {
      return { ok: false, error: 'browser storage is unavailable — save RAM will not persist' };
    }
    ls.setItem(key, value);
    return { ok: true };
  } catch (err) {
    const quota =
      err &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.code === 22 ||
        err.code === 1014);
    return {
      ok: false,
      error: quota
        ? 'browser storage is full — could not save cartridge RAM'
        : 'browser storage is unavailable — could not save cartridge RAM',
    };
  }
}

function parseCart(bytes, name, hashHex) {
  let title = '';
  if (bytes.length >= 0x144) {
    for (let i = 0x134; i < 0x144; i++) {
      const b = bytes[i];
      if (b === 0) break;
      if (b >= 0x20 && b <= 0x7e) title += String.fromCharCode(b);
    }
  }
  title = title.trim();
  const cgb = bytes.length > 0x143 ? bytes[0x143] : 0;
  const format = cgb === 0x80 || cgb === 0xc0 ? 'GBC' : 'GB';
  const type = bytes.length > 0x147 ? bytes[0x147] : 0;
  const mapper = CART_TYPES[type] || `TYPE 0x${type.toString(16).padStart(2, '0').toUpperCase()}`;
  return {
    name,
    title: title || stripExt(name),
    format,
    mapper,
    slug: slugify(name),
    size: bytes.length,
    hash: hashHex,
  };
}

function presetForUrl(url, label) {
  const file = compact(basename(url));
  for (const p of PRESETS) if (file && (file === compact(p.file) || file === compact(p.id))) return p;
  const cLabel = compact(label || '');
  if (cLabel) {
    for (const p of PRESETS) if (cLabel === compact(p.label) || cLabel === compact(p.id)) return p;
  }
  return null;
}

function presetFallbacks(preset, primary) {
  return [...new Set([primary, preset.url, `/roms/${preset.file}`, `../roms/${preset.file}`])];
}

function resolveHost(mount) {
  let host = mount;
  if (typeof host === 'string') host = document.querySelector(host);
  if (!host && mount == null) host = document.getElementById('rom-panel');
  if (!host) {
    if (mount != null) throw new Error(`createRomPanel: mount ${String(mount)} not found`);
    host = document.createElement('section');
    host.id = 'rom-panel';
    document.body.appendChild(host);
  }
  if (!host.id) host.id = 'rom-panel';
  return host;
}

/* ---------- panel factory ---------- */

function createRomPanel({ mount, runtime, autoLoad = true } = {}) {
  if (!runtime || typeof runtime !== 'object') {
    throw new TypeError('createRomPanel: runtime is required');
  }
  if (typeof document === 'undefined') {
    throw new Error('createRomPanel: requires a DOM');
  }

  const host = resolveHost(mount);

  // Guard against double-invoked createRomPanel on the same mount.
  if (host.__romPanelHandle && typeof host.__romPanelHandle.destroy === 'function') {
    try {
      host.__romPanelHandle.destroy();
    } catch {
      /* previous instance already torn down */
    }
  }

  host.replaceChildren();
  host.dataset.romPanel = '06';
  host.innerHTML = TEMPLATE;

  const $ = (sel) => host.querySelector(sel);
  const badgeEl = $('[data-badge]');
  const cartEl = $('[data-cart]');
  const cartNameEl = $('.rom-cart-name');
  const cartFileEl = $('[data-file]');
  const formatEl = $('[data-format]');
  const specSizeEl = $('[data-spec="size"]');
  const specMapperEl = $('[data-spec="mapper"]');
  const specHashEl = $('[data-spec="hash"]');
  const specSramEl = $('[data-spec="sram"]');
  const sramReadEl = $('[data-sram-read]');
  const sramFillEl = $('[data-sram-fill]');
  const savedEl = $('[data-saved]');
  const statusEl = $('.rom-status');
  const errorEl = $('.rom-error');
  const romInput = $('[data-input="rom"]');
  const savInput = $('[data-input="sav"]');
  const pillBtns = Array.from(host.querySelectorAll('.rom-pill'));
  const actLoad = $('[data-act="load"]');
  const actImport = $('[data-act="import"]');
  const actExport = $('[data-act="export"]');
  const actSave = $('[data-act="save"]');

  // Drop veil lives on <body>, outside the panel.
  let veil = document.getElementById('drop-veil');
  if (veil) veil.remove();
  veil = document.createElement('div');
  veil.id = 'drop-veil';
  veil.className = 'drop-veil';
  veil.hidden = true;
  veil.setAttribute('aria-hidden', 'true');
  veil.innerHTML = VEIL_TEMPLATE;
  document.body.appendChild(veil);

  /* ---------- instance state ---------- */

  let destroyed = false;
  let loadSeq = 0;
  let loading = false;
  let loadingPresetId = null;
  let currentState = 'empty'; // 'empty' | 'loading' | 'ready' | 'error'
  let cart = null; // { name, title, slug, format, mapper, size, hash, bytes, key, presetId }
  let pendingLoad = null; // { seq, bytes, name, presetId, applied }
  let sramInfo = { size: 0, used: 0 };
  let savedStamp = null;
  let lastStored = null; // { key, encoded } mirrors what is currently persisted
  let framesSinceSave = 0;
  let sawFrameEvent = false;
  let lastSaveAt = 0;
  let dragDepth = 0;
  let veilVisible = false;
  const presetHashes = new Map();
  const unsubs = [];
  const timers = [];

  /* ---------- small UI helpers ---------- */

  function clearError() {
    if (!errorEl.hidden) {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  }

  function setError(message) {
    errorEl.textContent = message;
    errorEl.hidden = !message;
  }

  function setStatus(text, tone = 'idle') {
    statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  }

  function setBadge(kind, text) {
    badgeEl.dataset.badge = kind;
    badgeEl.textContent = text;
  }

  function renderSaved() {
    savedEl.textContent = savedStamp ? `saved ${savedStamp}` : 'not saved';
    savedEl.dataset.saved = savedStamp ? 'yes' : 'no';
    host.dataset.romSaved = savedStamp || '';
  }

  function snapshot() {
    return {
      state: currentState,
      loading,
      name: cart ? cart.name : null,
      slug: cart ? cart.slug : null,
      size: cart ? cart.size : 0,
      hash: cart ? cart.hash : null,
      format: cart ? cart.format : null,
      mapper: cart ? cart.mapper : null,
      presetId: cart ? cart.presetId : null,
      sramSize: sramInfo.size,
      sramUsed: sramInfo.used,
      saved: savedStamp,
      error: errorEl.hidden ? null : errorEl.textContent,
    };
  }

  function report() {
    const s = snapshot();
    host.dataset.romState = s.state;
    host.dataset.romName = s.name || '';
    host.dataset.romSlug = s.slug || '';
    host.dataset.romHash = s.hash || '';
    host.dataset.romSize = String(s.size || 0);
    host.dataset.romPreset = s.presetId || '';
    host.dataset.romSaved = s.saved || '';
    host.dataset.sramSize = String(s.sramSize || 0);
    host.dataset.sramUsed = String(s.sramUsed || 0);
    host.dataset.loading = s.loading ? '1' : '0';
    host.dataset.romError = s.error || '';
    host.setAttribute('aria-busy', s.loading ? 'true' : 'false');
    try {
      host.dispatchEvent(new CustomEvent(STATUS_EVENT, { bubbles: true, detail: s }));
    } catch {
      /* CustomEvent unavailable: dataset is still updated */
    }
    return s;
  }

  function updatePills() {
    for (const btn of pillBtns) {
      const id = btn.dataset.preset;
      const active = !!(cart && cart.presetId === id);
      const busy = loading && loadingPresetId === id;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.setAttribute('aria-busy', busy ? 'true' : 'false');
      btn.classList.toggle('is-active', active);
      btn.classList.toggle('is-loading', busy);
      btn.disabled = loading;
    }
  }

  function renderCart() {
    if (!cart) {
      cartEl.dataset.cart = 'empty';
      cartNameEl.textContent = 'No cartridge inserted';
      cartFileEl.textContent = 'pick a cartridge or drop a ROM';
      formatEl.hidden = true;
      formatEl.textContent = '';
      specSizeEl.textContent = '—';
      specMapperEl.textContent = '—';
      specHashEl.textContent = '—';
      specSramEl.textContent = '—';
      return;
    }
    cartEl.dataset.cart = 'loaded';
    cartNameEl.textContent = stripExt(cart.name);
    cartNameEl.title = cart.name;
    cartFileEl.textContent = `header title ${cart.title} · ${cart.format}`;
    formatEl.hidden = false;
    formatEl.textContent = `${cart.format} · ${fmtBytes(cart.size)}`;
    specSizeEl.textContent = fmtBytes(cart.size);
    specSizeEl.title = `${cart.size} bytes`;
    specMapperEl.textContent = cart.mapper;
    specHashEl.textContent = cart.hash;
    specHashEl.title = `fnv1a ${cart.hash}`;
  }

  /* ---------- SRAM helpers ---------- */

  function readSramBytes() {
    if (!runtime.hasRom || !runtime.core || typeof runtime.core.sramExport !== 'function') {
      return new Uint8Array(0);
    }
    try {
      const out = runtime.core.sramExport();
      if (out instanceof Uint8Array) return out;
      if (out instanceof ArrayBuffer) return new Uint8Array(out);
      if (out && typeof out.length === 'number') return new Uint8Array(out);
    } catch {
      /* fall through */
    }
    return new Uint8Array(0);
  }

  function importSramBytes(raw) {
    if (!runtime.core || typeof runtime.core.sramImport !== 'function') return -1;
    try {
      const n = runtime.core.sramImport(raw);
      return typeof n === 'number' ? n : n ? 1 : -1;
    } catch {
      return -1;
    }
  }

  function refreshSram() {
    const bytes = readSramBytes();
    const len = bytes.length;
    const used = len ? countNonZero(bytes) : 0;
    sramInfo = { size: len, used };

    if (!cart || !runtime.hasRom) {
      sramReadEl.textContent = '—';
      sramFillEl.style.width = '0%';
      specSramEl.textContent = '—';
    } else if (len === 0) {
      sramReadEl.textContent = 'no cartridge RAM';
      sramFillEl.style.width = '0%';
      specSramEl.textContent = 'none';
    } else {
      sramReadEl.textContent = `${fmtBytes(len)} · ${fmtBytes(used)} used`;
      sramFillEl.style.width = used ? `${Math.max((used / len) * 100, 1.5)}%` : '0%';
      specSramEl.textContent = fmtBytes(len);
    }
    host.dataset.sramSize = String(len);
    host.dataset.sramUsed = String(used);
    return sramInfo;
  }

  // Low-level persist. Never throws.
  function persist({ force = false } = {}) {
    if (!runtime.hasRom || !cart) return { ok: false, reason: 'no-cartridge' };
    if (!cart.key) {
      return {
        ok: false,
        reason: 'no-key',
        error: 'cartridge signature unavailable — reload it from this panel to save',
      };
    }
    let bytes;
    try {
      bytes = readSramBytes();
    } catch {
      return { ok: false, reason: 'export-failed', error: 'could not read cartridge RAM' };
    }
    const len = bytes.length;
    const used = len ? countNonZero(bytes) : 0;
    if (len === 0) return { ok: false, reason: 'no-sram' };
    if (!force && used === 0) return { ok: false, reason: 'empty' };

    let encoded;
    try {
      encoded = toBase64(bytes);
    } catch {
      return { ok: false, reason: 'encode-failed', error: 'could not encode cartridge RAM' };
    }

    if (!force && lastStored && lastStored.key === cart.key && lastStored.encoded === encoded) {
      if (!savedStamp) {
        savedStamp = clockString();
        renderSaved();
      }
      return { ok: true, unchanged: true, key: cart.key, bytes: len, used, savedAt: savedStamp };
    }

    const written = storageSet(cart.key, encoded);
    if (!written.ok) return { ok: false, reason: 'storage-failed', error: written.error };

    lastStored = { key: cart.key, encoded };
    savedStamp = clockString();
    lastSaveAt = now();
    framesSinceSave = 0;
    renderSaved();
    return { ok: true, key: cart.key, bytes: len, used, savedAt: savedStamp };
  }

  // Manual save: wraps persist with status + error reporting.
  function doSave({ manual = false } = {}) {
    if (destroyed) return { ok: false, reason: 'destroyed' };
    if (manual) clearError();
    const res = persist({ force: false });
    if (res.ok) {
      if (manual) {
        refreshSram();
        setStatus(
          res.unchanged ? 'cartridge RAM already saved — no changes' : `cartridge RAM saved (${fmtBytes(res.bytes)})`,
          'ok',
        );
        report();
      }
      return res;
    }
    if (res.reason === 'no-cartridge') {
      if (manual) {
        setError('load a cartridge first.');
        setStatus('no cartridge in slot');
        report();
      }
      return res;
    }
    if (res.reason === 'no-sram' || res.reason === 'empty') {
      if (manual) {
        setStatus('no cartridge RAM — nothing to save');
        report();
      }
      return res;
    }
    if (res.error && (manual || res.reason === 'storage-failed' || res.reason === 'export-failed')) {
      setError(res.error);
      if (manual) setStatus('save failed');
      report();
    }
    return res;
  }

  function save() {
    return doSave({ manual: true });
  }

  // Synchronous flush: cancel the pending autosave window and persist SRAM right now while the
  // outgoing cartridge and its core state are still loaded. Never throws.
  function flushSram() {
    framesSinceSave = 0;
    lastSaveAt = now();
    if (destroyed || !runtime.hasRom || !cart) return { ok: false, reason: 'no-cartridge' };
    try {
      return doSave({ manual: false });
    } catch {
      return { ok: false, reason: 'flush-failed' };
    }
  }

  /* ---------- cartridge load plumbing ---------- */

  function matchPreset(info, hashHex, explicit) {
    if (explicit) return explicit;
    const cn = compact(info.name);
    for (const p of PRESETS) {
      if (cn && (cn === compact(p.id) || cn === compact(p.label) || cn === compact(p.file))) return p.id;
      const known = presetHashes.get(p.id);
      if (known && known === hashHex) return p.id;
    }
    return null;
  }

  function applyLoadedCart(p) {
    p.applied = true;
    const bytes = p.bytes;
    const hashHex = hex8(fnv1a(bytes));
    const info = parseCart(bytes, p.name, hashHex);
    const presetId = matchPreset(info, hashHex, p.presetId);
    if (presetId) presetHashes.set(presetId, hashHex);
    // Built-in cartridges key off their preset id so a preset click and a dropped
    // copy of the same file share one save slot regardless of the display label.
    const keySlug = presetId || info.slug;
    const key = `${STORAGE_PREFIX}${keySlug}:${bytes.length}:${hashHex}`;

    cart = { ...info, bytes, key, presetId };
    savedStamp = null;
    lastStored = null;
    framesSinceSave = 0;
    lastSaveAt = now();
    clearError();
    renderCart();
    renderSaved();
    setBadge('ready', 'cartridge ready');
    currentState = 'ready';
    loading = false;
    loadingPresetId = null;

    const sram = readSramBytes();
    if (sram.length === 0) {
      setStatus('cartridge ready — no cartridge RAM', 'ok');
    } else {
      const stored = storageGet(key);
      let restored = 0;
      let rejected = false;
      if (stored) {
        try {
          const raw = fromBase64(stored);
          if (raw.length > 0) {
            const n = importSramBytes(raw);
            if (n >= 0) {
              restored = raw.length;
              lastStored = { key, encoded: stored };
            } else {
              rejected = true;
            }
          }
        } catch {
          rejected = true;
        }
      }
      if (restored) setStatus(`cartridge ready — restored ${restored} bytes to cartridge RAM`, 'ok');
      else if (rejected) setStatus('cartridge ready — stored save RAM was rejected by the cartridge', 'ok');
      else setStatus('cartridge ready — no save data in browser yet', 'ok');
    }

    refreshSram();
    updatePills();
    report();
  }

  function adoptExternal() {
    const name = sanitizeName(runtime.romName || 'cartridge.gb');
    const presetId = matchPreset({ name }, '', null);
    cart = {
      name,
      title: stripExt(name),
      slug: slugify(name),
      format: /\.gbc$/i.test(name) ? 'GBC' : 'GB',
      mapper: '—',
      size: 0,
      hash: '',
      bytes: null,
      key: null,
      presetId,
    };
    savedStamp = null;
    lastStored = null;
    framesSinceSave = 0;
    lastSaveAt = now();
    clearError();
    renderCart();
    renderSaved();
    setBadge('ready', 'cartridge ready');
    currentState = 'ready';
    loading = false;
    loadingPresetId = null;
    setStatus('cartridge loaded elsewhere — reload it from this panel to manage save RAM', 'ok');
    refreshSram();
    updatePills();
    report();
  }

  function failLoad(message, { statusText = 'load failed' } = {}) {
    loading = false;
    loadingPresetId = null;
    pendingLoad = null;
    const live = !!(cart && runtime.hasRom);
    currentState = live ? 'ready' : 'error';
    setBadge(live ? 'ready' : 'error', live ? 'cartridge ready' : 'no cartridge');
    setError(message);
    setStatus(live ? `still running ${cart.name} — ${statusText}` : statusText);
    renderCart();
    renderSaved();
    refreshSram();
    updatePills();
    report();
  }

  async function runLoad(p) {
    // p: { seq, bytes, name, presetId }
    const pending = { ...p, applied: false };
    pendingLoad = pending;
    setBadge('loading', 'initializing');
    setStatus(`initializing ${p.name}…`, 'busy');
    report();

    let result;
    try {
      result = await runtime.loadRom(p.bytes, p.name);
    } catch (err) {
      result = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    if (destroyed || p.seq !== loadSeq) return { ok: false, error: 'superseded' };

    const ok = result == null ? true : typeof result === 'object' ? result.ok !== false : !!result;
    if (!ok) {
      const detail = result && typeof result === 'object' && result.error ? `: ${result.error}` : '';
      const msg = `emulator refused the cartridge${detail}`;
      // core.loadRom() wiped the outgoing machine before rejecting: nothing is loaded now.
      cart = null;
      savedStamp = null;
      lastStored = null;
      framesSinceSave = 0;
      failLoad(msg, { statusText: 'cartridge refused' });
      return { ok: false, error: msg };
    }

    loading = false;
    loadingPresetId = null;
    if (pendingLoad && !pendingLoad.applied) applyLoadedCart(pendingLoad);
    else {
      updatePills();
      report();
    }
    return { ok: true, name: cart ? cart.name : p.name, size: p.bytes.length, presetId: cart ? cart.presetId : null };
  }

  async function loadUrlInternal(url, label, { presetId = null, fallbacks = null } = {}) {
    if (destroyed) return { ok: false, error: 'panel destroyed' };
    const seq = ++loadSeq;
    const name = sanitizeName(label || stripExt(basename(url)) || 'cartridge.gb');
    loading = true;
    loadingPresetId = presetId;
    currentState = 'loading';
    pendingLoad = null;
    clearError();
    setBadge('loading', 'loading');
    setStatus(`loading ${name}…`, 'busy');
    updatePills();
    report();

    const urls = fallbacks && fallbacks.length ? fallbacks : [url];
    let bytes = null;
    let fatal = null;
    let lastStatus = 0;
    let lastUrl = urls[0];
    let networkError = null;

    for (const candidate of urls) {
      if (destroyed || seq !== loadSeq) return { ok: false, error: 'superseded' };
      lastUrl = candidate;
      let res;
      try {
        res = await fetch(candidate, { cache: 'no-store' });
      } catch (err) {
        networkError = err && err.message ? err.message : String(err);
        break;
      }
      if (destroyed || seq !== loadSeq) return { ok: false, error: 'superseded' };
      if (!res.ok) {
        lastStatus = res.status;
        // Only 404 walks the fallback list; anything else is a real failure.
        if (res.status === 404) continue;
        fatal = `server returned ${res.status} for ${candidate}`;
        break;
      }
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared > MAX_ROM_BYTES) {
        fatal = `cartridge is too large (${fmtBytes(declared)}) — limit is 8 MiB`;
        break;
      }
      let buf;
      try {
        buf = await res.arrayBuffer();
      } catch (err) {
        networkError = err && err.message ? err.message : 'response interrupted';
        break;
      }
      if (destroyed || seq !== loadSeq) return { ok: false, error: 'superseded' };
      if (buf.byteLength > MAX_ROM_BYTES) {
        fatal = `cartridge is too large (${fmtBytes(buf.byteLength)}) — limit is 8 MiB`;
        break;
      }
      if (buf.byteLength < MIN_ROM_BYTES) {
        fatal = `not a valid cartridge (${buf.byteLength} bytes; need at least ${MIN_ROM_BYTES})`;
        break;
      }
      bytes = new Uint8Array(buf);
      break;
    }

    if (destroyed || seq !== loadSeq) return { ok: false, error: 'superseded' };

    if (!bytes) {
      let msg;
      if (fatal) msg = fatal;
      else if (networkError) msg = `could not reach the server for ${name} (${networkError})`;
      else if (lastStatus === 404) {
        msg = `${name} is missing from the server (404) — run python3 emu/web/serve.py from the repo root and try again`;
      } else msg = `${name} could not be loaded (${lastUrl})`;
      failLoad(msg);
      return { ok: false, error: msg };
    }

    return runLoad({ seq, bytes, name, presetId });
  }

  async function loadBytes(bytes, name = 'cartridge.gb') {
    if (destroyed) return { ok: false, error: 'panel destroyed' };
    const seq = ++loadSeq;
    const cleanName = sanitizeName(name);
    let copy;
    try {
      if (bytes instanceof Uint8Array) copy = bytes.slice();
      else if (bytes instanceof ArrayBuffer) copy = new Uint8Array(bytes.slice(0));
      else copy = new Uint8Array(bytes || []);
    } catch {
      const msg = 'could not read the cartridge file';
      failLoad(msg);
      return { ok: false, error: msg };
    }
    loading = true;
    loadingPresetId = null;
    currentState = 'loading';
    pendingLoad = null;
    clearError();
    updatePills();
    report();

    if (copy.length < MIN_ROM_BYTES) {
      const msg = `not a valid cartridge (${copy.length} bytes; need at least ${MIN_ROM_BYTES})`;
      failLoad(msg);
      return { ok: false, error: msg };
    }
    if (copy.length > MAX_ROM_BYTES) {
      const msg = `cartridge is too large (${fmtBytes(copy.length)}) — limit is 8 MiB`;
      failLoad(msg);
      return { ok: false, error: msg };
    }

    setBadge('loading', 'initializing');
    setStatus(`initializing ${cleanName}…`, 'busy');
    return runLoad({ seq, bytes: copy, name: cleanName, presetId: null });
  }

  async function loadUrl(url, label) {
    if (destroyed) return { ok: false, error: 'panel destroyed' };
    if (!url) return { ok: false, error: 'no cartridge URL given' };
    const preset = presetForUrl(url, label);
    const resolvedLabel = label || (preset ? preset.label : stripExt(basename(url)));
    const fallbacks = preset ? presetFallbacks(preset, url) : [url];
    return loadUrlInternal(url, resolvedLabel, { presetId: preset ? preset.id : null, fallbacks });
  }

  /* ---------- SRAM import / export ---------- */

  function importSavBytes(raw) {
    if (destroyed) return { ok: false, error: 'panel destroyed' };
    if (!cart || !runtime.hasRom) {
      const msg = 'load a cartridge first.';
      setError(msg);
      setStatus('import refused — no cartridge in slot');
      report();
      return { ok: false, error: msg };
    }
    clearError();
    let data;
    try {
      if (raw instanceof Uint8Array) data = raw;
      else if (raw instanceof ArrayBuffer) data = new Uint8Array(raw);
      else data = new Uint8Array(raw || []);
    } catch {
      const msg = 'could not read the save file.';
      setError(msg);
      setStatus('import failed');
      report();
      return { ok: false, error: msg };
    }
    if (data.length === 0) {
      const msg = 'save file is empty.';
      setError(msg);
      setStatus('import failed');
      report();
      return { ok: false, error: msg };
    }
    if (data.length > MAX_SRAM_BYTES) {
      const msg = `save file is too large (${data.length} bytes) — limit ${MAX_SRAM_BYTES} bytes.`;
      setError(msg);
      setStatus('import failed');
      report();
      return { ok: false, error: msg };
    }
    if (readSramBytes().length === 0) {
      const msg = 'cartridge rejected the save data — this cartridge has no cartridge RAM.';
      setError(msg);
      setStatus('import failed');
      report();
      return { ok: false, error: msg };
    }
    const n = importSramBytes(data);
    if (!(n >= 0)) {
      const msg = 'cartridge rejected the save data (size mismatch).';
      setError(msg);
      setStatus('import failed');
      report();
      return { ok: false, error: msg };
    }

    savedStamp = null;
    lastStored = null;
    renderSaved();
    const stored = persist({ force: true });
    refreshSram();

    let statusText = `imported ${data.length} bytes`;
    const cap = sramInfo.size;
    if (cap > 0 && data.length > cap) statusText += ` — only ${cap} bytes fit cartridge RAM`;
    setStatus(statusText, 'ok');
    if (!stored.ok && stored.error) setError(stored.error);

    // Nudge debugger / consumers to re-read cartridge RAM; harmless if unsupported.
    if (typeof runtime.emit === 'function') {
      try {
        runtime.emit('state');
      } catch {
        /* optional */
      }
    }
    report();
    return { ok: true, bytes: data.length, imported: n, stored: !!stored.ok };
  }

  function exportSav() {
    if (destroyed) return { ok: false, error: 'panel destroyed' };
    clearError();
    if (!cart || !runtime.hasRom) {
      const msg = 'load a cartridge first.';
      setError(msg);
      setStatus('export refused — no cartridge in slot');
      report();
      return { ok: false, error: msg };
    }
    const bytes = readSramBytes();
    if (bytes.length === 0) {
      const msg = 'no cartridge RAM to export.';
      setError(msg);
      setStatus('export refused — no cartridge RAM');
      report();
      return { ok: false, error: msg };
    }
    const used = countNonZero(bytes);
    const filename = `${cart.slug}.sav`;
    try {
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* already revoked */
        }
      }, 4000);
    } catch {
      const msg = 'could not create the .sav download.';
      setError(msg);
      setStatus('export failed');
      report();
      return { ok: false, error: msg };
    }
    setStatus(
      used > 0
        ? `exported ${fmtBytes(bytes.length)} to ${filename}`
        : `exported ${fmtBytes(bytes.length)} to ${filename} (empty cartridge RAM)`,
      'ok',
    );
    report();
    return { ok: true, bytes: bytes.length, used, filename };
  }

  /* ---------- file intake ---------- */

  function showError(message) {
    setError(message);
    setStatus('something went wrong with that file');
    report();
  }

  async function fileToBytes(file) {
    if (typeof file.arrayBuffer === 'function') return new Uint8Array(await file.arrayBuffer());
    return await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(fr.error || new Error('read failed'));
      fr.readAsArrayBuffer(file);
    });
  }

  async function importSavFile(file) {
    if (destroyed) return { ok: false, error: 'panel destroyed' };
    if (!cart || !runtime.hasRom) {
      const msg = 'load a cartridge first.';
      setError(msg);
      setStatus('import refused — no cartridge in slot');
      report();
      return { ok: false, error: msg };
    }
    let raw;
    try {
      raw = await fileToBytes(file);
    } catch {
      const msg = `could not read ${file.name || 'the save file'}.`;
      showError(msg);
      return { ok: false, error: msg };
    }
    if (destroyed) return { ok: false, error: 'panel destroyed' };
    return importSavBytes(raw);
  }

  async function handleFileList(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length || destroyed) return;
    const savFile = files.find((f) => /\.sav$/i.test(f.name || ''));
    const romFile = files.find((f) => !/\.sav$/i.test(f.name || ''));
    clearError();
    if (romFile) {
      let bytes;
      try {
        bytes = await fileToBytes(romFile);
      } catch {
        showError(`could not read ${romFile.name || 'the cartridge file'}.`);
        return;
      }
      if (destroyed) return;
      const res = await loadBytes(bytes, romFile.name);
      if (!res.ok) return;
      if (savFile) await importSavFile(savFile);
    } else if (savFile) {
      await importSavFile(savFile);
    }
  }

  /* ---------- runtime event wiring ---------- */

  function handleRomEvent(ev) {
    if (destroyed) return;
    if (ev && ev.ok === false) {
      // Rejected gb_init: the core is unloaded and wiped; never adopt the failed cartridge.
      pendingLoad = null;
      if (!runtime.hasRom) {
        cart = null;
        savedStamp = null;
        lastStored = null;
        framesSinceSave = 0;
        renderCart();
        renderSaved();
        refreshSram();
        updatePills();
        report();
      }
      return;
    }
    if (pendingLoad && !pendingLoad.applied) {
      applyLoadedCart(pendingLoad);
      return;
    }
    if (!runtime.hasRom) return;
    if (!cart) {
      adoptExternal();
      return;
    }
    const liveName = runtime.romName ? sanitizeName(runtime.romName) : null;
    if (liveName && cart.name !== liveName) adoptExternal();
  }

  function bindRuntime(evt, fn) {
    if (typeof runtime.on !== 'function') return;
    try {
      const off = runtime.on(evt, fn);
      unsubs.push({ evt, fn, off: typeof off === 'function' ? off : null });
    } catch {
      /* event unsupported */
    }
  }

  bindRuntime('rom', handleRomEvent);
  // Runtime emits 'beforeload' before overwriting core state: flush pending SRAM while the old
  // cartridge is still live (covers panel loads, presets, drops and runtime.reset()).
  bindRuntime('beforeload', () => { flushSram(); });
  bindRuntime('frame', () => {
    if (destroyed) return;
    sawFrameEvent = true;
    framesSinceSave++;
  });
  bindRuntime('pause', () => {
    if (destroyed) return;
    if (runtime.hasRom && cart) doSave({ manual: false });
  });

  /* ---------- autosave + meter clock ---------- */

  function tick() {
    if (destroyed) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const prevSize = sramInfo.size;
    const prevUsed = sramInfo.used;
    refreshSram();
    if (sramInfo.size !== prevSize || sramInfo.used !== prevUsed) report();

    if (!runtime.hasRom || !cart) return;
    // Fallback for runtimes that do not emit 'frame': trust runtime.state.
    if (!sawFrameEvent && runtime.state === 'running') framesSinceSave++;
    const t = now();
    if (framesSinceSave > 0 && t - lastSaveAt >= AUTOSAVE_MS) {
      lastSaveAt = t;
      framesSinceSave = 0;
      doSave({ manual: false });
    }
  }

  /* ---------- DOM event wiring ---------- */

  function onPillClick(e) {
    const btn = e.currentTarget;
    const preset = PRESETS.find((p) => p.id === btn.dataset.preset);
    if (!preset) return;
    loadUrlInternal(preset.url, preset.label, {
      presetId: preset.id,
      fallbacks: presetFallbacks(preset, preset.url),
    });
  }

  function openPicker(input) {
    if (destroyed) return;
    try {
      input.value = '';
      input.click();
    } catch {
      showError('file picker is unavailable in this browser.');
    }
  }

  async function onRomInputChange() {
    const file = romInput.files && romInput.files[0];
    romInput.value = '';
    if (!file || destroyed) return;
    clearError();
    let bytes;
    try {
      bytes = await fileToBytes(file);
    } catch {
      showError(`could not read ${file.name || 'the cartridge file'}.`);
      return;
    }
    if (destroyed) return;
    await loadBytes(bytes, file.name);
  }

  async function onSavInputChange() {
    const file = savInput.files && savInput.files[0];
    savInput.value = '';
    if (!file || destroyed) return;
    await importSavFile(file);
  }

  function onLoadClick() {
    openPicker(romInput);
  }

  function onImportClick() {
    if (!cart || !runtime.hasRom) {
      clearError();
      importSavBytes(new Uint8Array(0)); // reports "load a cartridge first."
      return;
    }
    openPicker(savInput);
  }

  function onExportClick() {
    exportSav();
  }

  function onSaveClick() {
    save();
  }

  /* ---------- drag & drop ---------- */

  function dndHasFiles(e) {
    const dt = e.dataTransfer;
    if (!dt) return false;
    if (dt.types) {
      for (let i = 0; i < dt.types.length; i++) if (dt.types[i] === 'Files') return true;
      return false;
    }
    return !!(dt.files && dt.files.length);
  }

  function showVeil(show) {
    if (veilVisible === show) return;
    veilVisible = show;
    veil.hidden = !show;
    veil.setAttribute('aria-hidden', show ? 'false' : 'true');
    veil.classList.toggle('is-visible', show);
  }

  function onWinDragEnter(e) {
    if (!dndHasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    showVeil(true);
  }

  function onWinDragOver(e) {
    if (!dndHasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      try {
        e.dataTransfer.dropEffect = 'copy';
      } catch {
        /* read-only in some browsers */
      }
    }
    if (!veilVisible) showVeil(true);
  }

  function onWinDragLeave() {
    if (dragDepth <= 0) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) showVeil(false);
  }

  function onWinDragEnd() {
    dragDepth = 0;
    showVeil(false);
  }

  function onWinDrop(e) {
    dragDepth = 0;
    showVeil(false);
    if (!dndHasFiles(e)) return;
    e.preventDefault();
    const files = e.dataTransfer ? e.dataTransfer.files : null;
    if (files && files.length) handleFileList(files);
  }

  function onWinBlur() {
    dragDepth = 0;
    showVeil(false);
  }

  /* ---------- persistence lifecycle hooks ---------- */

  function onVisibilityChange() {
    if (document.visibilityState === 'hidden') flushSram();
  }

  function onPageHide() {
    flushSram();
  }

  function onBeforeUnload() {
    flushSram();
  }

  /* ---------- attach listeners ---------- */

  for (const btn of pillBtns) btn.addEventListener('click', onPillClick);
  actLoad.addEventListener('click', onLoadClick);
  actImport.addEventListener('click', onImportClick);
  actExport.addEventListener('click', onExportClick);
  actSave.addEventListener('click', onSaveClick);
  romInput.addEventListener('change', onRomInputChange);
  savInput.addEventListener('change', onSavInputChange);

  window.addEventListener('dragenter', onWinDragEnter);
  window.addEventListener('dragover', onWinDragOver);
  window.addEventListener('dragleave', onWinDragLeave);
  window.addEventListener('dragend', onWinDragEnd);
  window.addEventListener('drop', onWinDrop);
  window.addEventListener('blur', onWinBlur);

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('beforeunload', onBeforeUnload);

  timers.push(setInterval(tick, 1000));

  /* ---------- initial state ---------- */

  renderCart();
  renderSaved();
  updatePills();
  refreshSram();
  report();

  if (autoLoad) {
    const first = PRESETS[0];
    queueMicrotask(() => {
      if (destroyed) return;
      loadUrlInternal(first.url, first.label, {
        presetId: first.id,
        fallbacks: presetFallbacks(first, first.url),
      });
    });
  } else if (runtime.hasRom) {
    adoptExternal();
  } else {
    setBadge('empty', 'no cartridge');
    setStatus('no cartridge in slot — pick one above or drop a ROM');
    report();
  }

  /* ---------- teardown ---------- */

  function destroy() {
    if (destroyed) return;
    flushSram(); // persist any pending SRAM before the panel (and its cart binding) goes away
    destroyed = true;
    loadSeq++;
    for (const id of timers) clearInterval(id);
    timers.length = 0;

    for (const btn of pillBtns) btn.removeEventListener('click', onPillClick);
    actLoad.removeEventListener('click', onLoadClick);
    actImport.removeEventListener('click', onImportClick);
    actExport.removeEventListener('click', onExportClick);
    actSave.removeEventListener('click', onSaveClick);
    romInput.removeEventListener('change', onRomInputChange);
    savInput.removeEventListener('change', onSavInputChange);

    window.removeEventListener('dragenter', onWinDragEnter);
    window.removeEventListener('dragover', onWinDragOver);
    window.removeEventListener('dragleave', onWinDragLeave);
    window.removeEventListener('dragend', onWinDragEnd);
    window.removeEventListener('drop', onWinDrop);
    window.removeEventListener('blur', onWinBlur);

    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('beforeunload', onBeforeUnload);

    for (const sub of unsubs) {
      try {
        if (sub.off) sub.off();
        else if (typeof runtime.off === 'function') runtime.off(sub.evt, sub.fn);
      } catch {
        /* listener already gone */
      }
    }
    unsubs.length = 0;

    if (veil && veil.parentNode) veil.remove();
    veil = null;

    host.replaceChildren();
    delete host.__romPanelHandle;
    delete host.dataset.romPanel;
    for (const key of DATASET_KEYS) delete host.dataset[key];
    host.removeAttribute('aria-busy');
  }

  const handle = {
    loadUrl,
    loadBytes,
    destroy,
    save,
    exportSav,
    // extras beyond the required surface; safe for parent to ignore
    importSavBytes,
    loadPreset(id) {
      const preset = PRESETS.find((p) => p.id === id);
      if (!preset) return Promise.resolve({ ok: false, error: 'unknown preset' });
      return loadUrlInternal(preset.url, preset.label, {
        presetId: preset.id,
        fallbacks: presetFallbacks(preset, preset.url),
      });
    },
    get state() {
      return snapshot();
    },
    get element() {
      return host;
    },
    get cart() {
      return cart;
    },
  };

  host.__romPanelHandle = handle;
  return handle;
}
return { createRomPanel };
})();

/* ---- timeline.js — transport, rewind scrubber, display settings ---- */
const { createTimeline } = (() => {
// web/timeline.js — transport controls, rewind timeline scrubber and display settings.
//
// createTimeline({ mount, settingsMount, runtime })
//   -> { refresh(resetCache?), destroy() }
//
// Runtime contract (every call is feature-detected and guarded):
//   runtime.on(evt, cb) / off(evt, cb)   evt: 'frame'|'rewind'|'state'|'pause'|'rom'|'debug'
//   runtime.play/pause/toggle/stepFrame/stepInstruction/stepBack/stepForward/
//           rewindStart/rewindStop/scrubToIndex/scrubBy/scrubToFraction/runUntil/
//           setColor/setGrid
//   runtime.frameInfo -> { frame,total,index,count,capacity,offset,isLive,state }
//   runtime.timeline() -> { capacity,count,cursor,head,frames:number[] }
//   runtime.snapshotFrameNo(i), runtime.getSnapshotFb(i) -> Uint8Array(92160)
//   runtime.color, runtime.grid, runtime.state, runtime.hasRom, runtime.breakpoints (Set)
// (snapshotFrameNo/getSnapshotFb are read from runtime top-level first, with
//  timeline()-object fallbacks, so either shape works.)
//
// No global key listeners are installed here on purpose: the controls module owns
// R / Space / game keys. The scrubber itself handles ArrowLeft/Right, PageUp/Down,
// Up/Down and Home/End only when the strip is focused.

const THUMB_W = 160;
const THUMB_H = 144;
const FB_BYTES = THUMB_W * THUMB_H * 4; // 92160
const MAX_THUMBS = 28;
const THUMB_CACHE_MAX = 64;
const POOL_MAX = 24;
const PENDING_MAX = 64;
const STATIC_MS = 100; // ~10 Hz filmstrip refresh while running
const PAD_X_CSS = 6;   // horizontal strip inset; scrubbing uses [padX, W-padX]
const LS_COLOR = 'tetrachromatic:color';
const LS_GRID = 'tetrachromatic:grid';

const SVG_OPEN = '<svg viewBox="0 0 20 20" width="15" height="15" focusable="false" aria-hidden="true" fill="currentColor" stroke="none">';
const ICON_REWIND = SVG_OPEN + '<path d="M9.5 4.5 3.5 10l6 5.5V4.5Zm7 0L10.5 10l6 5.5V4.5Z"/></svg>';
const ICON_BACK = SVG_OPEN + '<path d="M5 4h2v12H5zm11 .5L8.5 10l7.5 5.5V4.5Z"/></svg>';
const ICON_FWD = SVG_OPEN + '<path d="M13 4h2v12h-2zM4 4.5 11.5 10 4 15.5V4.5Z"/></svg>';
const ICON_PLAY = SVG_OPEN + '<path d="M6.5 3.5 16.5 10l-10 6.5V3.5Z"/></svg>';
const ICON_PAUSE = SVG_OPEN + '<path d="M5.5 4h3.2v12H5.5zm5.8 0h3.2v12h-3.2z"/></svg>';
const ICON_INSN = SVG_OPEN + '<path d="M5 4.5 11 10l-6 5.5V4.5Zm8 10h4v2.2h-4z"/></svg>';
const ICON_BP = '<svg viewBox="0 0 20 20" width="15" height="15" focusable="false" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M10 3.2 16.8 10 10 16.8 3.2 10Z"/><circle cx="10" cy="10" r="1.9" fill="currentColor" stroke="none"/></svg>';

const TEMPLATE = `
<section class="tl" aria-label="Transport and timeline">
  <div class="tl-bar">
    <div class="tl-keys" role="group" aria-label="Transport controls">
      <button type="button" class="tl-key tl-key--rewind" data-act="rewind" aria-label="Hold to rewind" aria-pressed="false" title="Hold to rewind · hold R">
        <span class="tl-ico" aria-hidden="true">${ICON_REWIND}</span>
        <span class="tl-key-label">REWIND</span>
        <kbd class="tl-kbd">R</kbd>
      </button>
      <button type="button" class="tl-key" data-act="back" aria-label="Back 1 frame" title="Back 1 frame">
        <span class="tl-ico" aria-hidden="true">${ICON_BACK}</span>
        <span class="tl-key-label">BACK 1F</span>
      </button>
      <button type="button" class="tl-key tl-key--primary" data-act="toggle" data-playing="false" aria-label="Play" title="Play · Space">
        <span class="tl-ico" aria-hidden="true" data-toggle-icon>${ICON_PLAY}</span>
        <span class="tl-key-label" data-toggle-label>PLAY</span>
        <kbd class="tl-kbd">space</kbd>
      </button>
      <button type="button" class="tl-key" data-act="fwd" aria-label="Forward 1 frame" title="Forward 1 frame">
        <span class="tl-ico" aria-hidden="true">${ICON_FWD}</span>
        <span class="tl-key-label">FWD 1F</span>
      </button>
      <button type="button" class="tl-key" data-act="insn" aria-label="Step one instruction" title="Step one instruction">
        <span class="tl-ico" aria-hidden="true">${ICON_INSN}</span>
        <span class="tl-key-label">STEP INSN</span>
      </button>
      <button type="button" class="tl-key tl-key--ghost" data-act="run" aria-label="Run to breakpoint" title="Run to next breakpoint">
        <span class="tl-ico" aria-hidden="true">${ICON_BP}</span>
        <span class="tl-key-label">RUN TO BP</span>
      </button>
    </div>
    <div class="tl-readout">
      <div class="tl-frame">
        <span class="tl-micro">FRAME</span>
        <span class="tl-frame-num" data-frame>000000</span>
      </div>
      <div class="tl-stat">
        <span class="tl-micro">OFFSET</span>
        <span class="tl-stat-val" data-delta data-live="true">LIVE</span>
      </div>
      <div class="tl-stat">
        <span class="tl-micro">BUFFER</span>
        <span class="tl-stat-val" data-buffer>0/0</span>
      </div>
      <div class="tl-state" data-state-box>
        <span class="tl-led" aria-hidden="true"></span>
        <span data-state-text>IDLE</span>
      </div>
    </div>
  </div>
  <div class="tl-strip">
    <div class="tl-bezel">
      <div class="tl-canvas-wrap">
        <canvas class="tl-canvas" data-canvas tabindex="0" role="slider" aria-label="Timeline scrubber" aria-orientation="horizontal" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-valuetext="frame 000000"></canvas>
        <div class="tl-tip" data-tip hidden></div>
      </div>
    </div>
    <div class="tl-foot">
      <span class="tl-foot-l">OLDEST</span>
      <span class="tl-foot-hint" data-hint>DRAG TO SCRUB · ← → STEP · HOME/END</span>
      <span class="tl-foot-r">LIVE</span>
    </div>
  </div>
</section>`;

const COLOR_ORDER = [1, 2, 0, 3];
const COLOR_DESC = {
  1: 'Chromatic USB capture colors.',
  2: 'Warm tones from the Chromatic LCD drive matrix.',
  0: 'Unfiltered RGB555 straight from the core. No correction.',
  3: 'Original green four-tone dot-matrix palette.'
};

const SETTINGS_TEMPLATE = `
<section class="ds-card" aria-labelledby="ds-title">
  <header class="ds-head">
    <h2 class="ds-title" id="ds-title">DISPLAY</h2>
    <span class="ds-tag">160 × 144 · FLAT PANEL</span>
  </header>
  <div class="ds-field">
    <span class="ds-label" id="ds-color-label">COLOR PROFILE</span>
    <div class="ds-seg" role="radiogroup" aria-labelledby="ds-color-label">
      <input class="ds-seg-input" type="radio" name="tl-color-mode" id="tl-color-1" value="1" checked>
      <label class="ds-seg-opt" for="tl-color-1">Chromatic UVC</label>
      <input class="ds-seg-input" type="radio" name="tl-color-mode" id="tl-color-2" value="2">
      <label class="ds-seg-opt" for="tl-color-2">LCD</label>
      <input class="ds-seg-input" type="radio" name="tl-color-mode" id="tl-color-0" value="0">
      <label class="ds-seg-opt" for="tl-color-0">Raw RGB</label>
      <input class="ds-seg-input" type="radio" name="tl-color-mode" id="tl-color-3" value="3">
      <label class="ds-seg-opt" for="tl-color-3">DMG Classic</label>
    </div>
    <p class="ds-desc" data-color-desc>Chromatic USB capture colors.</p>
  </div>
  <div class="ds-field ds-row">
    <div class="ds-row-text">
      <span class="ds-label" id="ds-grid-label">PIXEL GRID</span>
      <p class="ds-desc" data-grid-desc>Subpixel gaps and scanline mask off. Clean pixels.</p>
    </div>
    <button type="button" class="ds-switch" data-grid-switch role="switch" aria-checked="false" aria-labelledby="ds-grid-label">
      <span class="ds-switch-thumb" aria-hidden="true"></span>
    </button>
  </div>
  <dl class="ds-specs">
    <div class="ds-spec"><dt>SPEED</dt><dd>59.7275 Hz</dd></div>
    <div class="ds-spec"><dt>RESOLUTION</dt><dd>160 × 144</dd></div>
    <div class="ds-spec"><dt>CLOCK</dt><dd>4.194304 MHz</dd></div>
  </dl>
</section>`;

function createTimeline({ mount, settingsMount, runtime } = {}) {
  if (!mount) throw new Error('createTimeline: mount element required');
  if (!runtime || typeof runtime !== 'object') throw new Error('createTimeline: runtime required');

  let destroyed = false;

  /* ---------------------------------------------------------------- helpers */

  const setText = (el, text) => { if (el && el.textContent !== text) el.textContent = text; };
  const pad = (n, width) => {
    const v = Math.max(0, Math.trunc(Number.isFinite(+n) ? +n : 0));
    return String(v).padStart(width, '0');
  };
  const lsGet = (key) => { try { return window.localStorage.getItem(key); } catch { return null; } };
  const lsSet = (key, value) => { try { window.localStorage.setItem(key, value); } catch { /* private mode */ } };

  function getFrameInfo() {
    let fi = runtime.frameInfo;
    if (typeof fi === 'function') { try { fi = fi(); } catch { fi = null; } }
    return fi && typeof fi === 'object' ? fi : {};
  }
  function getTimeline() {
    let tl = runtime.timeline;
    if (typeof tl === 'function') { try { tl = tl(); } catch { tl = null; } }
    if (!tl || typeof tl !== 'object') return null;
    // runtime.timeline() returns plain ring metadata; per-entry accessors live on runtime.
    if (typeof tl.snapshotFrameNo !== 'function' && typeof runtime.snapshotFrameNo === 'function') {
      tl.snapshotFrameNo = (i) => runtime.snapshotFrameNo(i);
      if (typeof tl.getSnapshotFb !== 'function' && typeof runtime.getSnapshotFb === 'function') {
        tl.getSnapshotFb = (i) => runtime.getSnapshotFb(i);
      }
    }
    return tl;
  }
  function snapNo(tl, index) {
    // 02-runtime exposes frames[] on timeline() plus runtime.snapshotFrameNo(i).
    if (tl && Array.isArray(tl.frames) && index >= 0 && index < tl.frames.length) {
      const value = tl.frames[index];
      if (Number.isFinite(+value) && +value >= 0) return Math.round(+value);
    }
    try {
      if (typeof runtime.snapshotFrameNo === 'function') {
        const value = runtime.snapshotFrameNo(index);
        if (Number.isFinite(+value) && +value >= 0) return Math.round(+value);
      }
      if (tl && typeof tl.snapshotFrameNo === 'function') {
        const value = tl.snapshotFrameNo(index);
        if (Number.isFinite(+value) && +value >= 0) return Math.round(+value);
      }
    } catch { /* ignore */ }
    return NaN;
  }
  function stateName(fi) {
    const raw = (typeof runtime.state === 'string' && runtime.state) ||
      (fi && typeof fi.state === 'string' && fi.state) || '';
    const s = String(raw).toLowerCase();
    if (s === 'rewinding' || s === 'rewind') return 'rewinding';
    if (s === 'running' || s === 'playing' || s === 'run') return 'running';
    if (s === 'paused' || s === 'pause') return 'paused';
    if (s) return s;
    return runtime.hasRom ? 'paused' : 'idle';
  }

  function readView() {
    const fi = getFrameInfo();
    const tl = getTimeline();
    const rawCount = tl && Number.isFinite(+tl.count) ? +tl.count : fi.count;
    const count = Math.max(0, Number.isFinite(+rawCount) ? Math.round(+rawCount) : 0);
    const rawCap = (tl && tl.capacity) ?? fi.capacity ?? count;
    const capacity = Math.max(count, Number.isFinite(+rawCap) ? Math.round(+rawCap) : count);

    let cursor;
    if (tl && Number.isFinite(+tl.cursor)) cursor = Math.round(+tl.cursor);
    else if (Number.isFinite(+fi.index)) cursor = Math.round(+fi.index);
    else cursor = count - 1;
    cursor = count <= 0 ? 0 : Math.min(count - 1, Math.max(0, cursor));

    const state = stateName(fi);
    const headNo = count > 0 ? snapNo(tl, count - 1) : NaN;
    const curNo = count > 0 ? snapNo(tl, cursor) : NaN;

    const frame = Number.isFinite(+fi.frame) ? Math.round(+fi.frame)
      : (Number.isFinite(curNo) ? curNo : 0);

    let offset;
    if (Number.isFinite(+fi.offset)) offset = Math.max(0, Math.round(+fi.offset));
    else if (Number.isFinite(headNo) && Number.isFinite(curNo)) offset = Math.max(0, headNo - curNo);
    else offset = Math.max(0, count - 1 - cursor);

    const isLive = typeof fi.isLive === 'boolean' ? fi.isLive : offset === 0;
    return { tl, count, capacity, cursor, state, frame, headNo, curNo, offset, isLive, hasRom: !!runtime.hasRom };
  }

  /* ------------------------------------------------------------ DOM + refs */

  mount.innerHTML = TEMPLATE;
  const root = mount.querySelector('.tl');
  const elCanvas = mount.querySelector('[data-canvas]');
  const elWrap = mount.querySelector('.tl-canvas-wrap');
  const elTip = mount.querySelector('[data-tip]');
  const elFrame = mount.querySelector('[data-frame]');
  const elDelta = mount.querySelector('[data-delta]');
  const elBuffer = mount.querySelector('[data-buffer]');
  const elStateBox = mount.querySelector('[data-state-box]');
  const elStateText = mount.querySelector('[data-state-text]');
  const elHint = mount.querySelector('[data-hint]');

  const btnRewind = mount.querySelector('[data-act="rewind"]');
  const btnBack = mount.querySelector('[data-act="back"]');
  const btnToggle = mount.querySelector('[data-act="toggle"]');
  const btnFwd = mount.querySelector('[data-act="fwd"]');
  const btnInsn = mount.querySelector('[data-act="insn"]');
  const btnRun = mount.querySelector('[data-act="run"]');
  const toggleIcon = mount.querySelector('[data-toggle-icon]');
  const toggleLabel = mount.querySelector('[data-toggle-label]');
  const actionButtons = [btnRewind, btnBack, btnToggle, btnFwd, btnInsn, btnRun].filter(Boolean);

  const domSubs = [];
  const listen = (target, type, handler, opts) => {
    if (!target) return;
    target.addEventListener(type, handler, opts);
    domSubs.push([target, type, handler, opts]);
  };
  const subs = [];
  const onRuntime = (event, handler) => {
    if (typeof runtime.on !== 'function') return;
    try { runtime.on(event, handler); subs.push([event, handler]); } catch { /* ignore */ }
  };

  /* ------------------------------------------------------------- canvases */

  const staticCanvas = document.createElement('canvas');
  const staticCtx = staticCanvas.getContext('2d');
  const mainCtx = elCanvas.getContext('2d');

  let cssW = 0, cssH = 0, dpr = 1;
  const G = {
    D: 1, W: 0, H: 0, padX: 6, x0: 6, x1: 10,
    bandTop: 6, bandH: 42, gap: 2,
    tickTop: 53, tickBase: 59, trackY: 63, trackH: 4,
    lineTop: 4, lineBottom: 70, handleY: 71
  };

  function fitCanvas(c, w, h) {
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
  }
  function computeGeom() {
    const D = dpr, W = elCanvas.width, H = elCanvas.height;
    G.D = D; G.W = W; G.H = H;
    G.padX = Math.round(PAD_X_CSS * D);
    G.x0 = G.padX;
    G.x1 = Math.max(G.x0 + 2, W - G.padX);
    G.bandTop = Math.round(6 * D);
    G.bandH = Math.max(Math.round(18 * D), Math.min(H - Math.round(30 * D), Math.round(48 * D)) - G.bandTop);
    G.gap = Math.max(1, Math.round(2 * D));
    G.tickTop = Math.round(53 * D);
    G.tickBase = Math.round(59 * D);
    G.trackY = Math.round(63 * D);
    G.trackH = Math.max(2, Math.round(4 * D));
    G.lineTop = Math.round(4 * D);
    G.lineBottom = G.trackY + G.trackH + Math.round(3 * D);
    G.handleY = G.lineBottom + Math.round(D);
  }
  function xAtIndex(index, count) {
    if (count <= 1) return G.x1;
    return G.x0 + (index / (count - 1)) * (G.x1 - G.x0);
  }
  function measure() {
    const cw = elCanvas.clientWidth || 0;
    const ch = elCanvas.clientHeight || 0;
    const d = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    if (cw === cssW && ch === cssH && d === dpr) return;
    cssW = cw; cssH = ch; dpr = d;
    if (cw < 8 || ch < 8) return; // hidden; ResizeObserver will poke us
    const w = Math.max(8, Math.round(cw * d));
    const h = Math.max(8, Math.round(ch * d));
    fitCanvas(elCanvas, w, h);
    fitCanvas(staticCanvas, w, h);
    computeGeom();
    needsStatic = true;
    lastStaticAt = -1e9; // never throttle a resize
  }

  /* ------------------------------------------------------ thumbnail cache */

  // Cache keyed by frameNo (fallback: -(index+1) when frameNo is unavailable). While the
  // ring fills, sampled frame numbers drift slowly, so a nearest-frame lookup within half
  // a filmstrip stride keeps every cell populated without re-rendering all of them each tick.
  const thumbCache = new Map(); // frameNo key -> canvas (Map order = recency)
  const pending = new Map();    // frameNo key -> entry index to capture
  const canvasPool = [];

  function acquireCanvas() {
    const c = canvasPool.pop();
    if (c) return c;
    const n = document.createElement('canvas');
    n.width = THUMB_W; n.height = THUMB_H;
    return n;
  }
  function releaseCanvas(c) {
    if (c && canvasPool.length < POOL_MAX) canvasPool.push(c);
  }
  function cacheLookup(key, tol) {
    const exact = thumbCache.get(key);
    if (exact) {
      thumbCache.delete(key); thumbCache.set(key, exact); // bump recency
      return { canvas: exact, exact: true, diff: 0 };
    }
    if (key < 0 || !(tol > 0)) return null;
    let bestKey = null, bestDiff = Infinity;
    for (const k of thumbCache.keys()) {
      if (k < 0) continue;
      const d = Math.abs(k - key);
      if (d < bestDiff) { bestDiff = d; bestKey = k; }
    }
    if (bestKey !== null && bestDiff <= tol) {
      return { canvas: thumbCache.get(bestKey), exact: false, diff: bestDiff };
    }
    return null;
  }
  function setCached(key, canvas) {
    const prev = thumbCache.get(key);
    if (prev) { thumbCache.delete(key); if (prev !== canvas) releaseCanvas(prev); }
    thumbCache.set(key, canvas);
    while (thumbCache.size > THUMB_CACHE_MAX) {
      const first = thumbCache.keys().next();
      if (first.done) break;
      const old = thumbCache.get(first.value);
      thumbCache.delete(first.value);
      releaseCanvas(old);
    }
  }
  function clearThumbs() {
    for (const canvas of thumbCache.values()) releaseCanvas(canvas);
    thumbCache.clear();
    pending.clear();
    needsStatic = true;
  }
  // A paused setColor() re-renders the cursor snapshot in place (same frameNo, new pixels),
  // so the cached thumbnail for that frameNo is dropped explicitly.
  function invalidateKey(key) {
    const prev = thumbCache.get(key);
    if (prev) { releaseCanvas(prev); thumbCache.delete(key); }
    pending.delete(key);
    needsStatic = true;
  }
  function buildThumb(tl, index, key) {
    let fb = null;
    try {
      if (typeof runtime.getSnapshotFb === 'function') fb = runtime.getSnapshotFb(index);
      else if (tl && typeof tl.getSnapshotFb === 'function') fb = tl.getSnapshotFb(index);
    } catch { fb = null; }
    if (!fb || typeof fb.length !== 'number' || fb.length < FB_BYTES) return false;
    try {
      const src = new Uint8ClampedArray(FB_BYTES);
      if (typeof fb.subarray === 'function') src.set(fb.subarray(0, FB_BYTES));
      else for (let i = 0; i < FB_BYTES; i++) src[i] = fb[i];
      // Raw framebuffers may carry alpha 0; thumbnails must be opaque.
      for (let i = 3; i < FB_BYTES; i += 4) src[i] = 255;
      const img = new ImageData(src, THUMB_W, THUMB_H);
      const c = acquireCanvas();
      const g = c.getContext('2d');
      if (!g) return false;
      g.putImageData(img, 0, 0);
      // The ring may have advanced while the job waited; key by what we actually drew.
      const actual = snapNo(tl, index);
      const actualKey = Number.isFinite(actual) ? actual : key;
      setCached(actualKey, c);
      return true;
    } catch { return false; }
  }

  /* ------------------------------------------------------------- settings */

  let settingsEls = null;
  let currentColor = 1;
  let currentGrid = false;
  let appliedColor = null;
  let appliedGrid = null;

  function applyColor(id, persist) {
    if (COLOR_DESC[id] === undefined) return;
    currentColor = id;
    if (typeof runtime.setColor === 'function') {
      appliedColor = id;
      try { runtime.setColor(id); } catch { /* ignore */ }
    }
    if (persist) lsSet(LS_COLOR, String(id));
    syncSettings();
  }
  function applyGrid(on, persist) {
    currentGrid = !!on;
    if (typeof runtime.setGrid === 'function') {
      appliedGrid = currentGrid;
      try { runtime.setGrid(currentGrid); } catch { /* ignore */ }
    }
    if (persist) lsSet(LS_GRID, currentGrid ? '1' : '0');
    syncSettings();
  }
  function syncSettings() {
    if (!settingsEls) return;
    const { radios, sw, colorDesc, gridDesc } = settingsEls;
    if (typeof runtime.setColor === 'function' && Number.isFinite(+runtime.color)) {
      const rc = +runtime.color;
      if (COLOR_DESC[rc] !== undefined && rc !== currentColor && rc !== appliedColor) {
        currentColor = rc; appliedColor = rc;
      }
    }
    if (typeof runtime.setGrid === 'function' && typeof runtime.grid === 'boolean') {
      if (runtime.grid !== currentGrid && runtime.grid !== appliedGrid) {
        currentGrid = runtime.grid; appliedGrid = runtime.grid;
      }
    }
    for (const [id, input] of radios) {
      const want = id === currentColor;
      if (input.checked !== want) input.checked = want;
    }
    setText(colorDesc, COLOR_DESC[currentColor] || COLOR_DESC[1]);
    const on = currentGrid ? 'true' : 'false';
    if (sw.getAttribute('aria-checked') !== on) sw.setAttribute('aria-checked', on);
    setText(gridDesc, currentGrid
      ? 'Subpixel triad gaps and scanline mask on.'
      : 'Subpixel gaps and scanline mask off. Clean pixels.');
  }
  function initSettings() {
    if (!settingsMount) return;
    settingsMount.innerHTML = SETTINGS_TEMPLATE;
    const sw = settingsMount.querySelector('[data-grid-switch]');
    const colorDesc = settingsMount.querySelector('[data-color-desc]');
    const gridDesc = settingsMount.querySelector('[data-grid-desc]');
    const radios = new Map();
    for (const id of COLOR_ORDER) {
      const input = settingsMount.querySelector(`#tl-color-${id}`);
      if (input) radios.set(id, input);
    }
    if (!sw || !radios.size) return;
    settingsEls = { radios, sw, colorDesc, gridDesc };

    const storedColorRaw = lsGet(LS_COLOR);
    const storedColor = storedColorRaw !== null && storedColorRaw !== '' && [0, 1, 2, 3].includes(+storedColorRaw)
      ? +storedColorRaw : null;
    const runtimeColor = Number.isFinite(+runtime.color) && [0, 1, 2, 3].includes(+runtime.color)
      ? +runtime.color : null;
    currentColor = storedColor ?? runtimeColor ?? 1;
    if (typeof runtime.setColor === 'function' &&
        (storedColor !== null || runtimeColor === null || runtimeColor !== currentColor)) {
      try { runtime.setColor(currentColor); appliedColor = currentColor; } catch { /* ignore */ }
    }

    const storedGridRaw = lsGet(LS_GRID);
    const storedGrid = storedGridRaw === '1' || storedGridRaw === 'true' || storedGridRaw === 'on' ? true
      : (storedGridRaw === '0' || storedGridRaw === 'false' || storedGridRaw === 'off' ? false : null);
    const runtimeGrid = typeof runtime.grid === 'boolean' ? runtime.grid : null;
    currentGrid = storedGrid ?? runtimeGrid ?? false;
    if (typeof runtime.setGrid === 'function' &&
        (storedGrid !== null || runtimeGrid === null || runtimeGrid !== currentGrid)) {
      try { runtime.setGrid(currentGrid); appliedGrid = currentGrid; } catch { /* ignore */ }
    }

    for (const [id, input] of radios) {
      const handler = () => { if (input.checked) applyColor(id, true); };
      input.addEventListener('change', handler);
      domSubs.push([input, 'change', handler]);
    }
    const switchHandler = () => applyGrid(sw.getAttribute('aria-checked') !== 'true', true);
    sw.addEventListener('click', switchHandler);
    domSubs.push([sw, 'click', switchHandler]);

    syncSettings();
  }

  /* ------------------------------------------------------ static strip draw */

  let needsStatic = true;
  let lastStaticAt = -1e9;

  function drawPlaceholder(ctx, x, y, w, h) {
    ctx.fillStyle = '#111214';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = '#1d1f22';
    ctx.fillRect(x, y, w, 1);
    ctx.fillRect(x, y + h - 1, w, 1);
  }

  function rebuildStatic(v) {
    if (!G.W || !G.H || G.W < 8 || G.H < 8 || !staticCtx) return;
    const ctx = staticCtx;
    const { W, H, D, x0, x1, bandTop, bandH, gap, tickTop, tickBase, trackY, trackH } = G;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#0b0b0c';
    ctx.fillRect(0, 0, W, H);

    const count = v.count;
    const live = v.state === 'running' || v.state === 'rewinding';
    // Up to 28 cells, but keep each cell at least ~34 CSS px wide so thumbs stay readable
    // inside narrow columns instead of shredding the strip into confetti.
    const minSlot = Math.max(8, Math.round(38 * D));
    const fitN = Math.max(1, Math.floor((x1 - x0) / minSlot));
    const n = count > 0 ? Math.min(MAX_THUMBS, count, fitN) : Math.min(MAX_THUMBS, fitN);
    const slot = (x1 - x0) / n;
    const maxCellW = Math.round(bandH * (THUMB_W / THUMB_H));
    const cellW = Math.max(2, Math.min(maxCellW, Math.floor(slot - gap)));
    const cellH = Math.min(bandH, Math.round(cellW * (THUMB_H / THUMB_W)));
    const cellY = bandTop + Math.round((bandH - cellH) / 2);
    const stride = count > 1 ? (count - 1) / Math.max(1, n - 1) : 1;
    const staleTol = Math.max(4, Math.ceil(stride));

    for (let k = 0; k < n; k++) {
      const slotX = x0 + k * slot;
      const cx = Math.round(slotX + (slot - cellW) / 2);
      if (count === 0) { drawPlaceholder(ctx, cx, cellY, cellW, cellH); continue; }
      const idx = count > 1 ? Math.round(k * (count - 1) / (n - 1)) : 0;
      const fno = snapNo(v.tl, idx);
      const key = Number.isFinite(fno) ? fno : -(idx + 1);
      const hit = cacheLookup(key, staleTol);
      if (hit) ctx.drawImage(hit.canvas, 0, 0, THUMB_W, THUMB_H, cx, cellY, cellW, cellH);
      else drawPlaceholder(ctx, cx, cellY, cellW, cellH);
      // Queue an exact capture when the cell is empty, stale enough to notice, or we are paused
      // (paused: drift is static, so converge to exact thumbs at 4 per rAF slice).
      const wantFresh = !hit || (!hit.exact && (!live || hit.diff > staleTol / 2));
      if (wantFresh && !pending.has(key) && pending.size < PENDING_MAX) pending.set(key, idx);
    }

    // ticks: one filled tick per entry (strided when dense), taller every ~60 frames
    if (count > 0) {
      const tw = Math.max(1, Math.round(D));
      const step = Math.max(1, Math.ceil(count / 150));
      const majorEvery = Math.max(1, Math.round(60 / step));
      for (let i = 0, m = 0; i < count; i += step, m++) {
        const x = Math.round(xAtIndex(i, count));
        const major = m % majorEvery === 0;
        ctx.fillStyle = major ? '#66655f' : '#3a3d42';
        const top = major ? tickTop - Math.round(2 * D) : tickTop;
        ctx.fillRect(x, top, tw, tickBase - top);
      }
    }

    // track bar under the ticks
    ctx.fillStyle = '#121316';
    ctx.fillRect(x0, trackY, x1 - x0, trackH);
    const barH = Math.max(1, Math.round(trackH / 2));
    ctx.fillStyle = '#3c3f45';
    ctx.fillRect(x0, trackY + Math.round((trackH - barH) / 2), x1 - x0, barH);
    const capW = Math.max(1, Math.round(D));
    ctx.fillStyle = '#66655f';
    ctx.fillRect(x0, trackY - Math.round(D), capW, trackH + Math.round(2 * D));
    ctx.fillRect(x1 - capW, trackY - Math.round(D), capW, trackH + Math.round(2 * D));
  }

  /* ------------------------------------------------------------ overlay draw */

  let dragIndex = null;

  function drawOverlay(v) {
    if (!mainCtx || !G.W || !G.H) return;
    const ctx = mainCtx;
    const { W, H, D, x0, x1, lineTop, lineBottom, handleY } = G;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, W, H);
    if (staticCanvas.width === W && staticCanvas.height === H) ctx.drawImage(staticCanvas, 0, 0);

    const count = v.count;
    if (count < 1) return;

    const hw = Math.max(1, Math.round(D));
    const cur = dragIndex != null ? Math.min(count - 1, Math.max(0, dragIndex)) : v.cursor;
    const headX = Math.round(xAtIndex(count - 1, count));
    const curX = Math.round(xAtIndex(cur, count));

    // live head marker (amber), slightly taller than the cursor line
    ctx.fillStyle = '#ffd23f';
    ctx.fillRect(headX - Math.floor(hw / 2), lineTop - Math.round(3 * D), hw, (lineBottom - lineTop) + Math.round(6 * D));

    // hover guide
    if (hoverIndex != null && !dragging && hoverX != null) {
      ctx.fillStyle = 'rgba(242,240,234,0.24)';
      ctx.fillRect(Math.round(hoverX), lineTop, hw, lineBottom - lineTop);
    }

    // cursor line + handle, pulsing while rewinding
    const pulse = v.state === 'rewinding'
      ? 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(performance.now() / 90))
      : 1;
    ctx.globalAlpha = pulse;
    ctx.fillStyle = '#ff5a1f';
    const cw = Math.max(2, Math.round(2 * D));
    ctx.fillRect(curX - Math.floor(cw / 2), lineTop, cw, handleY - lineTop);
    const halfW = Math.round(5 * D);
    const tri = Math.round(6 * D);
    ctx.beginPath();
    ctx.moveTo(curX - halfW, handleY);
    ctx.lineTo(curX + halfW, handleY);
    ctx.lineTo(curX, handleY + tri);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  /* --------------------------------------------------------------- scheduler */

  let timer = 0;
  let timerDue = Infinity;
  let rafId = 0;
  let hiddenDirty = false;

  function schedule(delay) {
    if (destroyed) return;
    if (timer) {
      if (delay >= timerDue) return;
      clearTimeout(timer);
      timer = 0;
    }
    timerDue = delay;
    timer = setTimeout(() => {
      timer = 0; timerDue = Infinity;
      if (!rafId && !destroyed) rafId = requestAnimationFrame(frameTick);
    }, delay);
  }

  function frameTick() {
    rafId = 0;
    if (destroyed) return;
    if (document.hidden) { hiddenDirty = true; return; }
    hiddenDirty = false;
    const now = performance.now();
    measure();
    const v = (view = readView());

    // build up to 4 queued thumbnails per slice so scrubbing stays smooth
    if (pending.size) {
      let built = 0;
      for (const [key, idx] of pending) {
        if (built >= 4) break;
        pending.delete(key);
        if (buildThumb(v.tl, idx, key)) built++;
      }
      if (built) needsStatic = true;
    }

    let deferred = false;
    if (needsStatic) {
      const live = v.state === 'running' || v.state === 'rewinding';
      const wait = live && !pending.size ? Math.max(0, STATIC_MS - (now - lastStaticAt)) : 0;
      if (wait > 1) { deferred = true; schedule(wait); }
      else { rebuildStatic(v); lastStaticAt = now; needsStatic = false; }
    }

    drawOverlay(v);

    if (v.state === 'rewinding') schedule(16);
    else if (pending.size) schedule(16);
    else if (needsStatic && !deferred) schedule(0);
  }

  /* ---------------------------------------------------------------- readout */

  let view = readView();
  let hoverIndex = null;
  let hoverX = null;
  let dragging = false;
  let dragId = null;

  function syncReadout(v = (view = readView())) {
    const frameNo = Number.isFinite(v.frame) ? v.frame : (Number.isFinite(v.curNo) ? v.curNo : 0);
    setText(elFrame, pad(frameNo, 6));
    const live = v.offset === 0;
    setText(elDelta, live ? 'LIVE' : `-${pad(v.offset, 3)} / ${v.count}`);
    if (elDelta) elDelta.dataset.live = live ? 'true' : 'false';
    setText(elBuffer, `${v.count}/${v.capacity}`);
    const st = v.state || 'idle';
    if (root.dataset.state !== st) root.dataset.state = st;
    if (elStateBox && elStateBox.dataset.state !== st) elStateBox.dataset.state = st;
    setText(elStateText, st.toUpperCase());
    const empty = v.count === 0;
    setText(elHint, empty
      ? (v.hasRom ? 'NO HISTORY YET · PLAY OR STEP TO CAPTURE' : 'NO CARTRIDGE LOADED')
      : 'DRAG TO SCRUB · ← → STEP · HOME/END');
    const max = Math.max(0, v.count - 1);
    if (elCanvas.getAttribute('aria-valuemax') !== String(max)) elCanvas.setAttribute('aria-valuemax', String(max));
    const now = String(v.cursor);
    if (elCanvas.getAttribute('aria-valuenow') !== now) elCanvas.setAttribute('aria-valuenow', now);
    const vt = `frame ${pad(frameNo, 6)}${live ? ', live' : `, ${v.offset} behind live`}`;
    if (elCanvas.getAttribute('aria-valuetext') !== vt) elCanvas.setAttribute('aria-valuetext', vt);
  }

  function canRunToBp() {
    if (typeof runtime.runUntil !== 'function') return false;
    const bp = runtime.breakpoints;
    if (!bp) return false;
    if (typeof bp.size === 'number') return bp.size > 0;
    if (Array.isArray(bp)) return bp.length > 0;
    if (typeof bp === 'object') return Object.keys(bp).length > 0;
    return !!bp;
  }

  function syncControls() {
    const has = !!runtime.hasRom;
    for (const b of actionButtons) {
      if (b === btnRun) continue;
      if (b.disabled === has) b.disabled = !has;
    }
    if (btnRun) {
      const dis = !has || !canRunToBp();
      if (btnRun.disabled !== dis) btnRun.disabled = dis;
      const tip = dis ? 'Run to next breakpoint (no breakpoints set)' : 'Run to next breakpoint';
      if (btnRun.title !== tip) btnRun.title = tip;
    }
    const st = stateName(getFrameInfo());
    const running = st === 'running';
    if (btnToggle && btnToggle.dataset.playing !== String(running)) {
      btnToggle.dataset.playing = String(running);
      btnToggle.setAttribute('aria-label', running ? 'Pause' : 'Play');
      btnToggle.title = (running ? 'Pause' : 'Play') + ' · Space';
      setText(toggleLabel, running ? 'PAUSE' : 'PLAY');
      if (toggleIcon) toggleIcon.innerHTML = running ? ICON_PAUSE : ICON_PLAY;
    }
    const rew = st === 'rewinding';
    if (btnRewind) {
      if (btnRewind.classList.contains('is-held') !== rew) btnRewind.classList.toggle('is-held', rew);
      const pressed = rew ? 'true' : 'false';
      if (btnRewind.getAttribute('aria-pressed') !== pressed) btnRewind.setAttribute('aria-pressed', pressed);
    }
  }

  let syncRaf = 0;
  function syncAll() {
    if (destroyed) return;
    const v = (view = readView());
    syncControls();
    syncReadout(v);
    syncSettings();
    requestDraw(false);
  }
  function refreshSoon() {
    if (syncRaf || destroyed) return;
    syncRaf = requestAnimationFrame(() => {
      syncRaf = 0;
      if (destroyed) return;
      syncAll();
      schedule(0);
    });
  }
  function requestDraw(staticToo) {
    if (destroyed) return;
    if (staticToo) needsStatic = true;
    schedule(0);
  }

  /* ---------------------------------------------------------------- actions */

  function afterAction() {
    if (destroyed) return;
    syncControls();
    syncReadout();
    needsStatic = true;
    schedule(0);
  }
  function safeCall(name, ...args) {
    if (typeof runtime[name] !== 'function') return;
    try { runtime[name](...args); } catch (err) { console.warn('[timeline]', name, err); }
  }

  // rewind hold (pointer + keyboard on the button + window blur safety)
  let rewindHeld = false;
  let tapTimer = 0;
  function rewindPress() {
    if (destroyed || rewindHeld || !runtime.hasRom) return;
    rewindHeld = true;
    safeCall('rewindStart');
    syncControls();
    refreshSoon();
  }
  function rewindRelease() {
    if (!rewindHeld) return;
    rewindHeld = false;
    safeCall('rewindStop');
    syncControls();
    refreshSoon();
  }
  function bindHoldButton(btn) {
    if (!btn) return;
    listen(btn, 'pointerdown', (e) => {
      if (btn.disabled) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      rewindPress();
    });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
      listen(btn, type, () => rewindRelease());
    }
    listen(btn, 'keydown', (e) => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) rewindPress();
    });
    listen(btn, 'keyup', (e) => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      e.stopPropagation();
      rewindRelease();
    });
    listen(btn, 'blur', () => rewindRelease());
    // assistive tech activation arrives as a click without pointer events
    listen(btn, 'click', (e) => {
      if (e.detail !== 0 || rewindHeld) return;
      rewindPress();
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => { tapTimer = 0; rewindRelease(); }, 160);
    });
  }

  function bindTapButton(btn, fn) {
    if (!btn) return;
    listen(btn, 'click', (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      fn(e);
      afterAction();
    });
  }

  bindHoldButton(btnRewind);
  bindTapButton(btnBack, () => safeCall('stepBack'));
  bindTapButton(btnFwd, () => {
    // At the live head, "forward 1 frame" executes the next frame; when rewound it walks the ring.
    const fi = getFrameInfo();
    const atHead = !!(fi && (fi.isLive || (fi.count > 0 && fi.index >= fi.count - 1)));
    if (atHead) safeCall('stepFrame');
    else safeCall('stepForward');
  });
  bindTapButton(btnInsn, () => safeCall('stepInstruction'));
  bindTapButton(btnRun, () => safeCall('runUntil'));
  bindTapButton(btnToggle, () => safeCall('toggle'));

  /* ---------------------------------------------------------------- scrubbing */

  let scrubRaf = 0;
  let scrubFractionValue = null;

  function scrubFraction(f) {
    f = Math.min(1, Math.max(0, f));
    const v = readView();
    if (v.count < 1) return -1;
    const idx = v.count > 1 ? Math.round(f * (v.count - 1)) : 0;
    if (typeof runtime.scrubToFraction === 'function') safeCall('scrubToFraction', f);
    else if (typeof runtime.scrubToIndex === 'function') safeCall('scrubToIndex', idx);
    else if (typeof runtime.scrubBy === 'function') { const d = idx - v.cursor; if (d) safeCall('scrubBy', d); }
    return idx;
  }
  function scrubIndex(i) {
    const v = readView();
    if (v.count < 1) return 0;
    const idx = Math.min(v.count - 1, Math.max(0, Math.round(i)));
    if (typeof runtime.scrubToIndex === 'function') safeCall('scrubToIndex', idx);
    else if (typeof runtime.scrubToFraction === 'function') safeCall('scrubToFraction', v.count > 1 ? idx / (v.count - 1) : 1);
    else if (typeof runtime.scrubBy === 'function') { const d = idx - v.cursor; if (d) safeCall('scrubBy', d); }
    return idx;
  }
  function scrubStep(delta) {
    const v = readView();
    if (v.count < 1) return;
    if (typeof runtime.scrubBy === 'function') safeCall('scrubBy', delta);
    else scrubIndex(v.cursor + delta);
    refreshSoon();
  }
  function queueScrubFraction(f) {
    scrubFractionValue = f;
    if (scrubRaf) return;
    scrubRaf = requestAnimationFrame(() => {
      scrubRaf = 0;
      const f = scrubFractionValue;
      scrubFractionValue = null;
      if (destroyed || f == null) return;
      const idx = scrubFraction(f);
      if (idx >= 0) dragIndex = idx;
      const v = (view = readView());
      syncReadout(v);
      syncControls();
      schedule(0);
    });
  }

  /* ----------------------------------------------------------------- tooltip */

  function hideTip() {
    if (elTip && !elTip.hidden) elTip.hidden = true;
  }
  function updateTipAt(idx, xDev) {
    if (!elTip) return;
    const v = readView();
    if (idx == null || v.count < 1) { hideTip(); return; }
    const no = snapNo(v.tl, idx);
    let text;
    if (Number.isFinite(no)) {
      const head = snapNo(v.tl, v.count - 1);
      const delta = Number.isFinite(head) ? no - head : 0;
      text = `frame ${pad(no, 6)} · ${delta === 0 ? 'live' : delta}`;
    } else {
      text = `slot ${pad(idx, 3)} / ${v.count}`;
    }
    setText(elTip, text);
    const cssX = xDev / dpr;
    const minX = 58, maxX = Math.max(minX, cssW - 58);
    elTip.style.left = `${Math.min(maxX, Math.max(minX, cssX)).toFixed(1)}px`;
    if (elTip.hidden) elTip.hidden = false;
  }
  function pointerXDevice(clientX) {
    const rect = elCanvas.getBoundingClientRect();
    if (!rect.width) return null;
    return (clientX - rect.left) * (elCanvas.width / rect.width);
  }
  function indexFromX(xDev, count) {
    if (count < 1 || !G.x1 || G.x1 <= G.x0) return null;
    const f = Math.min(1, Math.max(0, (xDev - G.x0) / (G.x1 - G.x0)));
    return count > 1 ? Math.round(f * (count - 1)) : 0;
  }
  function hoverFromX(clientX) {
    const xDev = pointerXDevice(clientX);
    if (xDev == null) return;
    const v = (view = readView());
    if (v.count < 1) { clearHover(); return; }
    const idx = indexFromX(xDev, v.count);
    if (idx == null) return;
    hoverIndex = idx;
    hoverX = xAtIndex(idx, v.count);
    updateTipAt(idx, hoverX);
    schedule(0);
  }
  function clearHover() {
    const active = hoverIndex != null || (elTip && !elTip.hidden);
    hoverIndex = null;
    hoverX = null;
    hideTip();
    if (active) schedule(0);
  }
  function dragFromX(clientX) {
    const xDev = pointerXDevice(clientX);
    if (xDev == null) return;
    const v = (view = readView());
    if (v.count < 1) return;
    const idx = indexFromX(xDev, v.count);
    if (idx == null) return;
    const f = v.count > 1 ? idx / (v.count - 1) : 1;
    dragIndex = idx;
    hoverIndex = null;
    hoverX = null;
    updateTipAt(idx, xAtIndex(idx, v.count));
    queueScrubFraction(f);
    schedule(0);
  }
  function endDrag(e, keepHover) {
    if (!dragging) return;
    dragging = false;
    dragId = null;
    dragIndex = null;
    elCanvas.classList.remove('is-dragging');
    if (!keepHover) clearHover();
    schedule(0);
  }

  // Drag moves/ends are tracked on window so a captured or escaped pointer keeps scrubbing
  // even if the pointer leaves the strip (and so a capture hiccup can never freeze the drag).
  listen(elCanvas, 'pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const v = (view = readView());
    if (v.count < 1) return;
    e.preventDefault();
    try { elCanvas.focus({ preventScroll: true }); } catch { /* ignore */ }
    dragging = true;
    dragId = e.pointerId;
    try { elCanvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    elCanvas.classList.add('is-dragging');
    dragFromX(e.clientX);
  });

  listen(elCanvas, 'pointermove', (e) => {
    if (!dragging) hoverFromX(e.clientX);
  });
  listen(elCanvas, 'pointerleave', () => { if (!dragging) clearHover(); });

  const onWindowPointerMove = (e) => {
    if (!dragging) return;
    if (dragId != null && e.pointerId !== dragId) return;
    if (e.cancelable) e.preventDefault();
    dragFromX(e.clientX);
  };
  const onWindowPointerUp = (e) => {
    if (rewindHeld) rewindRelease();
    if (!dragging) return;
    if (dragId != null && e.pointerId !== dragId) return;
    const mouse = e.pointerType === 'mouse';
    endDrag(e, false);
    if (mouse) hoverFromX(e.clientX);
  };
  const onWindowPointerCancel = (e) => {
    if (rewindHeld) rewindRelease();
    if (!dragging) return;
    if (dragId != null && e.pointerId !== dragId) return;
    endDrag(e, false);
  };
  window.addEventListener('pointermove', onWindowPointerMove);
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('pointercancel', onWindowPointerCancel);

  listen(elCanvas, 'keydown', (e) => {
    e.stopPropagation(); // keep scrubber keys scoped to the slider (never game/transport hotkeys)
    const v = (view = readView());
    if (v.count < 1) return;
    const big = e.shiftKey ? 10 : 1;
    switch (e.key) {
      case 'ArrowLeft': case 'ArrowDown': e.preventDefault(); scrubStep(-big); break;
      case 'ArrowRight': case 'ArrowUp': e.preventDefault(); scrubStep(big); break;
      case 'PageUp': e.preventDefault(); scrubStep(-10); break;
      case 'PageDown': e.preventDefault(); scrubStep(10); break;
      case 'Home': e.preventDefault(); scrubIndex(0); refreshSoon(); break;
      case 'End': e.preventDefault(); scrubIndex(v.count - 1); refreshSoon(); break;
      default: break;
    }
  });

  /* ------------------------------------------------------------ runtime events */

  onRuntime('frame', () => {
    if (destroyed) return;
    const v = (view = readView());
    syncControls();
    syncReadout(v);
    if (hoverIndex != null) { hoverIndex = null; hoverX = null; hideTip(); }
    needsStatic = true;
    schedule(0);
  });
  onRuntime('rewind', () => {
    if (destroyed) return;
    const v = (view = readView());
    syncReadout(v);
    syncControls();
    schedule(0);
  });
  let lastStateName = stateName(getFrameInfo());
  let lastColor = runtime.color;
  const onStateLike = () => {
    if (destroyed) return;
    const st = stateName(getFrameInfo());
    if (st !== lastStateName) { lastStateName = st; needsStatic = true; }
    // setColor() re-renders frames in the new colour mode: every cached filmstrip canvas is
    // colour-dependent, so drop them all rather than only the cursor key.
    if (runtime.color !== lastColor) {
      lastColor = runtime.color;
      clearThumbs();
    }
    syncAll();
    schedule(0);
  };
  onRuntime('state', onStateLike);
  onRuntime('pause', onStateLike);
  onRuntime('rom', () => {
    if (destroyed) return;
    clearThumbs();
    clearHover();
    dragIndex = null;
    needsStatic = true;
    syncAll();
    schedule(0);
  });
  onRuntime('debug', () => {
    if (destroyed) return;
    syncControls();
    schedule(0);
  });

  /* ------------------------------------------------------------ window wiring */

  let resizeObs = null;
  if (typeof ResizeObserver === 'function') {
    try {
      resizeObs = new ResizeObserver(() => { if (!destroyed) { needsStatic = true; schedule(0); } });
      resizeObs.observe(elCanvas);
    } catch { resizeObs = null; }
  }
  const onWindowResize = () => { if (!destroyed) { needsStatic = true; schedule(0); } };
  const onWindowBlur = () => { if (rewindHeld) rewindRelease(); };
  const onVisibility = () => {
    if (destroyed) return;
    if (document.hidden) { rewindRelease(); if (dragging) endDrag(null, false); return; }
    if (hiddenDirty) { hiddenDirty = false; needsStatic = true; schedule(0); }
  };
  window.addEventListener('resize', onWindowResize);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('visibilitychange', onVisibility);

  /* ------------------------------------------------------------ public API */

  function refresh(resetCache) {
    if (destroyed) return;
    if (resetCache) clearThumbs();
    needsStatic = true;
    syncAll();
    schedule(0);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (timer) { clearTimeout(timer); timer = 0; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (syncRaf) { cancelAnimationFrame(syncRaf); syncRaf = 0; }
    if (scrubRaf) { cancelAnimationFrame(scrubRaf); scrubRaf = 0; }
    if (tapTimer) { clearTimeout(tapTimer); tapTimer = 0; }
    window.removeEventListener('resize', onWindowResize);
    window.removeEventListener('blur', onWindowBlur);
    window.removeEventListener('pointermove', onWindowPointerMove);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('pointercancel', onWindowPointerCancel);
    document.removeEventListener('visibilitychange', onVisibility);
    if (resizeObs) { try { resizeObs.disconnect(); } catch { /* ignore */ } resizeObs = null; }
    for (const [target, type, handler, opts] of domSubs) {
      try { target.removeEventListener(type, handler, opts); } catch { /* ignore */ }
    }
    domSubs.length = 0;
    for (const [event, handler] of subs) {
      try {
        if (typeof runtime.off === 'function') runtime.off(event, handler);
        else if (typeof runtime.removeListener === 'function') runtime.removeListener(event, handler);
      } catch { /* ignore */ }
    }
    subs.length = 0;
    thumbCache.clear();
    pending.clear();
    canvasPool.length = 0;
    settingsEls = null;
    try { mount.innerHTML = ''; } catch { /* ignore */ }
    try { if (settingsMount) settingsMount.innerHTML = ''; } catch { /* ignore */ }
  }

  /* ---------------------------------------------------------------- startup */

  initSettings();
  measure();
  syncControls();
  syncReadout(readView());
  syncSettings();
  needsStatic = true;
  schedule(0);

  return { refresh, destroy };
}
return { createTimeline };
})();

/* ---- glue — boot, overlay, badges, audio/branch wiring (parent integration) ---- */
const __TETRA_BOOT__ = (() => {
  const q = (sel, root = document) => (root && root.querySelector ? root.querySelector(sel) : null);

  function overlayParts() {
    const el = q('#screen-overlay');
    return { el, kicker: q('.overlay-kicker', el), text: q('#overlay-text', el) };
  }
  function setOverlay(kicker, text, mode) {
    const o = overlayParts();
    if (!o.el) return;
    o.el.hidden = false;
    o.el.classList.remove('hidden');
    o.el.classList.toggle('is-error', mode === 'error');
    o.el.classList.toggle('is-loading', mode === 'loading');
    if (o.kicker && kicker != null) o.kicker.textContent = kicker;
    if (o.text && text != null) o.text.textContent = text;
  }
  function hideOverlay() {
    const o = overlayParts();
    if (!o.el) return;
    o.el.classList.add('hidden');
    o.el.hidden = true;
  }
  function setBadge(id, text, loaded) {
    const el = q('#' + id);
    if (!el) return;
    el.textContent = text;
    if (loaded !== undefined) el.classList.toggle('is-loaded', !!loaded);
  }

  // Canvas2D emergency renderer if shader.js fails to initialise on this device.
  function fallbackDisplay(canvas) {
    let ctx = null;
    try { ctx = canvas.getContext('2d'); } catch (_) { ctx = null; }
    return {
      draw(rgba, grid) {
        if (!ctx || !rgba || rgba.length < 92160) return;
        try {
          const bytes = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, 92160);
          ctx.putImageData(new ImageData(bytes, 160, 144), 0, 0);
          if (grid) {
            ctx.save();
            ctx.fillStyle = 'rgba(0,0,0,0.22)';
            for (let x = 1; x < 160; x++) ctx.fillRect(x, 0, 0.06, 144);
            for (let y = 1; y < 144; y++) ctx.fillRect(0, y, 160, 0.06);
            ctx.restore();
          }
        } catch (_) { /* ignore */ }
      },
      destroy() {},
    };
  }

  async function boot() {
    const canvas = q('#screen');
    let display = null;
    try { display = createDisplay(canvas); } catch (err) { console.warn('[tetra] shader display failed, using 2D fallback', err); }
    if (!display || typeof display.draw !== 'function') display = fallbackDisplay(canvas);
    // shader.js may swap in a fresh <canvas> node when falling back to Canvas2D; always resolve
    // the live node through getCanvas() instead of assuming the original element stayed mounted.
    let liveCanvas = canvas;
    try { liveCanvas = (display && typeof display.getCanvas === 'function' && display.getCanvas()) || canvas; } catch (_) { liveCanvas = canvas; }

    let core = null;
    let controls = null;
    let timeline = null;
    let debuggerUI = null;
    let romPanel = null;

    setOverlay('booting', 'loading chromatic.wasm', 'loading');
    setBadge('abi-badge', 'ABI — · loading');
    try {
      core = await createCore({ wasmUrl: './chromatic.wasm' });
    } catch (err) {
      console.error('[tetra] wasm load failed', err);
      setBadge('abi-badge', 'ABI — · wasm missing');
      setOverlay('wasm unavailable', 'could not load chromatic.wasm — serve emu/web with serve.py', 'error');
      window.__TETRA_ERROR__ = String((err && err.message) || err);
      return;
    }

    let diag = {};
    try { diag = core.diagnostics() || {}; } catch (_) { diag = {}; }
    const kib = diag.wasmBytes ? `${(diag.wasmBytes / 1024).toFixed(0)} KiB` : 'wasm';
    setBadge('abi-badge', `ABI ${core.abiVersion} · ${kib}`);
    const abiBadge = q('#abi-badge');
    if (abiBadge) {
      abiBadge.title = `abi v${core.abiVersion} · state ${core.stateSize} bytes · ${diag.wasmUrl || 'chromatic.wasm'}`;
      abiBadge.classList.add('is-loaded');
    }
    setOverlay('standby', 'insert a cartridge', 'loading');

    const runtime = new Runtime(core); // default ring capacity 300 frames (5 s at 59.7275 Hz)
    window.__TETRA = { core, runtime, display, canvas: liveCanvas, diagnostics: diag };

    const draw = (fb) => {
      if (!fb || fb.length < 92160) return;
      try { display.draw(fb, runtime.grid); } catch (err) { /* never let a draw error kill emulation */ }
    };

    // Drop queued PCM at every execution/state boundary so stale audio never bleeds across
    // ROM switches, rewind/scrub/step, pause, or play.
    const flushAudio = () => {
      const a = controls && controls.audio;
      if (a && typeof a.flush === 'function') {
        try { a.flush(); } catch (_) { /* audio is optional */ }
      }
    };
    const resumeAudio = () => {
      const a = controls && controls.audio;
      if (a && typeof a.resume === 'function') {
        try {
          const p = a.resume();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) { /* audio is optional */ }
      }
    };

    runtime.on('frame', (e) => {
      draw(e.fb);
      hideOverlay();
      const a = controls && controls.audio;
      // Only stream PCM while running; paused single-step frames also emit audio chunks.
      if (a && runtime.state === 'running' && e.audio && e.audio.length) {
        try { a.push(e.audio); } catch (err) { /* audio is optional */ }
      }
    });
    runtime.on('rewind', (e) => { draw(e.fb); flushAudio(); });
    let bootState = runtime.state;
    runtime.on('state', () => {
      const st = runtime.state;
      if (st === 'running' && bootState !== 'running') { flushAudio(); resumeAudio(); }
      bootState = st;
      draw(runtime.getFb());
      document.documentElement.dataset.state = st || '';
    });
    runtime.on('pause', () => {
      flushAudio();
      document.documentElement.dataset.state = runtime.state || '';
    });
    runtime.on('rom', flushAudio); // ROM load/switch/reset: drop outgoing audio queue
    runtime.on('rom', (e) => {
      if (e && e.ok !== false) {
        const name = String(e.name || runtime.romName || 'cartridge');
        setBadge('rom-badge', name.toLowerCase(), true);
        const badge = q('#rom-badge');
        if (badge) badge.title = `loaded · ${name}`;
        setOverlay('cartridge', `${name.toLowerCase()} · warming up`, 'loading');
        // Let the ROM panel restore cartridge RAM in the same tick before the clock starts.
        setTimeout(() => {
          try {
            if (runtime.hasRom && runtime.state === 'paused') runtime.play();
          } catch (err) { console.warn('[tetra] autoplay failed', err); }
        }, 0);
      } else {
        setBadge('rom-badge', 'no cartridge', false);
        setOverlay('no cartridge', 'drop a .gb / .gbc file here, or pick a cartridge above', 'error');
      }
    });

    // Mount modules. Controls creates the audio graph first so the frame handler can push PCM.
    try {
      controls = createControls({ mount: q('#audio-panel'), runtime });
    } catch (err) { console.error('[tetra] controls failed', err); controls = null; }

    try {
      timeline = createTimeline({ mount: q('#timeline-root'), settingsMount: q('#settings-panel'), runtime });
    } catch (err) { console.error('[tetra] timeline failed', err); timeline = null; }

    try {
      debuggerUI = createDebugger({ mount: q('#debugger'), runtime });
    } catch (err) { console.error('[tetra] debugger failed', err); debuggerUI = null; }

    runtime.on('rom', (e) => {
      if (e && e.ok !== false && controls && typeof controls.refresh === 'function') {
        try { controls.refresh(); } catch (_) { /* optional */ }
      }
    });

    try {
      romPanel = createRomPanel({ mount: q('#rom-panel'), runtime, autoLoad: true });
    } catch (err) {
      console.error('[tetra] rom panel failed', err);
      setOverlay('cartridge error', String((err && err.message) || err), 'error');
      romPanel = null;
    }

    window.__TETRA.controls = controls;
    window.__TETRA.timeline = timeline;
    window.__TETRA.debugger = debuggerUI;
    window.__TETRA.rom = romPanel;
    window.__TETRA.shader = display.name || 'shader';
    window.__TETRA.canvas = (() => {
      try { return (display && typeof display.getCanvas === 'function' && display.getCanvas()) || liveCanvas; } catch (_) { return liveCanvas; }
    })();
    window.__TETRA_READY__ = true;
    document.documentElement.dataset.ready = '1';
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { boot(); }, { once: true });
  } else {
    boot();
  }
  return { boot };
})();
