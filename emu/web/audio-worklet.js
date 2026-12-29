/*
 * Tetrachromatic audio output for the web build.
 *
 * One module, two roles:
 *   - main thread: import { createAudio } from './audio-worklet.js'
 *   - AudioWorkletGlobalScope:
 *       audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url))
 *
 * Audio is stereo interleaved Int16 at 44100 Hz, pushed synchronously from the
 * main thread. Transport is a lock-free SPSC ring in a SharedArrayBuffer when
 * one is available (serve.py sends COOP/COEP), otherwise a MessagePort-fed
 * ring inside the worklet. Volume, mute and flush are applied in the worklet
 * with short ramps so no edit produces a click.
 *
 * Channel masks (NR51 mute mask) are handled by the core; this module only
 * ever sees interleaved L/R frames.
 */

const SAMPLE_RATE = 44100;
const PROCESSOR_NAME = 'tetra-audio';

/* Ring geometry. RING_FRAMES and SCOPE_FRAMES must be powers of two. */
const RING_FRAMES = 32768; // ~0.74 s of stereo frames
const RING_MASK = RING_FRAMES - 1;
const RING_UNREAD_CAP = 2048; // ~46 ms latency ceiling: drop oldest beyond this
const SCOPE_FRAMES = 2048;
const SCOPE_MASK = SCOPE_FRAMES - 1;
const SCOPE_COPY_FRAMES = 1536; // 512 trigger search + 1024 draw window
const SCOPE_DRAW_FRAMES = 1024;
const SCOPE_TRIGGER_SPAN = 512;
const SCOPE_POST_FRAMES = 512; // fallback scope batching (frames)

/* Shared header: Int32Array, first 64 bytes of the SAB. */
const H_READ = 0; // monotonic read floor: consumer consumed + producer drop-oldest (atomic max)
const H_WRITE = 1; // producer-owned, monotonic frames written
const H_VOL = 2; // producer, Q16 volume 0..65536
const H_MUTE = 3; // producer, 0 or 1
const H_FLUSH_EPOCH = 4; // producer, incremented by flush()
const H_FLUSH_AT = 5; // producer, write position at flush
const H_SCOPE_WRITE = 6; // consumer-owned, monotonic scope frames written
const HEADER_INTS = 16;
const SAMPLE_OFFSET = HEADER_INTS * 4; // 64 bytes
const SAMPLE_BYTES = RING_FRAMES * 2 * 2;
const SCOPE_OFFSET = SAMPLE_OFFSET + SAMPLE_BYTES;
const SCOPE_BYTES = SCOPE_FRAMES * 2 * 4;
const SAB_BYTES = SCOPE_OFFSET + SCOPE_BYTES;

/* Ramps in samples at 44100 Hz. */
const FADE_SAMPLES = 192; // ~4.4 ms playback gate (start / stop / flush)
const GAIN_FADE_SAMPLES = 256; // ~5.8 ms volume / mute ramp
const INV_I16 = 1 / 32768;

/* Output-rate geometry. The core emits 44100 Hz stereo, but an AudioWorklet
 * renders at the context's device rate (often 48000 Hz). Resample in the
 * worklet when the rates differ and scale every output-side timer/ramp so the
 * wall-clock durations stay constant. */
const OUTPUT_RATE =
  typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : SAMPLE_RATE;
const RESAMPLE_BYPASS = Math.abs(OUTPUT_RATE - SAMPLE_RATE) < 1;
const RESAMPLE_STEP = RESAMPLE_BYPASS ? 1 : SAMPLE_RATE / OUTPUT_RATE;
const OUT_FADE_SAMPLES = Math.max(16, Math.round((FADE_SAMPLES * OUTPUT_RATE) / SAMPLE_RATE));
const ENV_STEP = 1 / OUT_FADE_SAMPLES;
const OUT_GAIN_FADE_SAMPLES = Math.max(
  16,
  Math.round((GAIN_FADE_SAMPLES * OUTPUT_RATE) / SAMPLE_RATE)
);
const GAIN_STEP = 1 / OUT_GAIN_FADE_SAMPLES;

/* Startup cushion: ~23 ms of source audio buffered before playback begins, so
 * rAF-driven pushes do not sit on an empty ring and underrun every frame. A
 * stream that only ever produces tiny pushes still starts after STARVE_TIMEOUT
 * (measured in output frames). */
const MIN_PREFILL_FRAMES = 1024;
const STARVE_TIMEOUT = Math.round(OUTPUT_RATE * 0.035); // ~35 ms

/* ------------------------------------------------------------------ */
/* AudioWorkletProcessor side                                          */
/* ------------------------------------------------------------------ */

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  class TetraAudioProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const opts = (options && options.processorOptions) || {};
      this.sabMode = !!opts.sab;
      this.hdr = null;
      this.scopeRing = null;
      this.rd = 0;
      this.wr = 0;
      this.volQ16 = 65536;
      this.muted = 0;
      this.lastEpoch = 0;
      this.scopeW = 0;
      this.env = 0;
      this.gain = 1;
      this.holdL = 0;
      this.holdR = 0;
      this.primed = false;
      this.starveWait = 0;
      this.quiet = 0;
      this.phase = 0; // resampler fractional input position, in [0, 1)
      this.postAcc = new Float32Array(SCOPE_POST_FRAMES * 2);
      this.postPos = 0;

      if (this.sabMode) {
        const sab = opts.sab;
        this.hdr = new Int32Array(sab, 0, HEADER_INTS);
        this.ring = new Int16Array(sab, SAMPLE_OFFSET, RING_FRAMES * 2);
        this.scopeRing = new Float32Array(sab, SCOPE_OFFSET, SCOPE_FRAMES * 2);
        // Honor a flush that happened before this node existed (boot/reconnect):
        // H_READ is a read floor, and an epoch bump may sit beyond it.
        this.lastEpoch = Atomics.load(this.hdr, H_FLUSH_EPOCH) | 0;
        const flushAt = Atomics.load(this.hdr, H_FLUSH_AT) | 0;
        this.rd = Atomics.load(this.hdr, H_READ) | 0;
        if (this.lastEpoch !== 0 && ((flushAt - this.rd) | 0) > 0) this.rd = flushAt;
        this.scopeW = Atomics.load(this.hdr, H_SCOPE_WRITE) | 0;
        this.volQ16 = Atomics.load(this.hdr, H_VOL) | 0;
        this.muted = Atomics.load(this.hdr, H_MUTE) | 0;
      } else {
        this.ring = new Int16Array(RING_FRAMES * 2);
        this.volQ16 = opts.volumeQ16 === undefined ? 65536 : opts.volumeQ16 | 0;
        this.muted = opts.muted ? 1 : 0;
        this.port.onmessage = (ev) => this.onPortMessage(ev.data);
      }
    }

    onPortMessage(msg) {
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'push': {
          const d = msg.data;
          if (d && d.length) this.appendFallback(d, Math.floor(d.length / 2));
          break;
        }
        case 'volume':
          this.volQ16 = msg.value | 0;
          break;
        case 'mute':
          this.muted = msg.value ? 1 : 0;
          break;
        case 'flush':
          // Apply immediately: messages are ordered, so pushes posted after
          // flush() land in a ring that already dropped the old backlog.
          this.rd = 0;
          this.wr = 0;
          this.phase = 0;
          if (this.env > 0) this.quiet = OUT_FADE_SAMPLES;
          this.primed = false;
          this.starveWait = 0;
          break;
        default:
          break;
      }
    }

    appendFallback(src, frames) {
      const ring = this.ring;
      let rd = this.rd;
      const wr = this.wr;
      let skip = 0;
      if (frames > RING_UNREAD_CAP) skip = frames - RING_UNREAD_CAP;
      let count = frames - skip;
      const free = (RING_FRAMES - ((wr - rd) | 0)) | 0;
      if (free <= 0) return;
      if (count > free) {
        const extra = count - free;
        skip += extra;
        count -= extra;
      }
      if (count <= 0) return;
      // Drop the oldest queued frames so unread stays within the latency cap.
      if (((wr + count - rd) | 0) > RING_UNREAD_CAP) {
        rd = (wr + count - RING_UNREAD_CAP) | 0;
      }
      for (let f = 0; f < count; f++) {
        const dst = ((wr + f) & RING_MASK) << 1;
        const s = (skip + f) << 1;
        ring[dst] = src[s] | 0;
        ring[dst + 1] = src[s + 1] | 0;
      }
      this.wr = (wr + count) | 0;
      this.rd = rd;
    }

    process(inputs, outputs) {
      const out = outputs && outputs[0];
      if (!out || out.length === 0) return true;
      const outL = out[0];
      const n = outL.length;
      if (!n) return true;
      const hasR = out.length > 1;
      const outR = hasR ? out[1] : null;

      const sabMode = this.sabMode;
      const hdr = this.hdr;
      const bypass = RESAMPLE_BYPASS;
      const step = RESAMPLE_STEP;
      let volQ16;
      let muted;
      let quiet = this.quiet;
      let primed = this.primed;
      let starveWait = this.starveWait;
      let phase = this.phase;
      let cut = false; // a flush/drop happened this block: fade before new audio

      if (sabMode) {
        const ep = Atomics.load(hdr, H_FLUSH_EPOCH) | 0;
        if (ep !== this.lastEpoch) {
          this.lastEpoch = ep;
          // Drop everything queued up to the flush boundary; anything pushed
          // after flush() keeps playing.
          this.rd = Atomics.load(hdr, H_FLUSH_AT) | 0;
          cut = true;
        }
        volQ16 = Atomics.load(hdr, H_VOL) | 0;
        muted = Atomics.load(hdr, H_MUTE) | 0;
      } else {
        volQ16 = this.volQ16;
        muted = this.muted;
      }

      let targetGain = muted ? 0 : volQ16 / 65536;
      if (!(targetGain >= 0)) targetGain = 0;
      else if (targetGain > 1) targetGain = 1;

      let gain = this.gain;
      let env = this.env;
      let holdL = this.holdL;
      let holdR = this.holdR;
      let rd = this.rd;
      const wr = sabMode ? Atomics.load(hdr, H_WRITE) | 0 : this.wr;
      const ring = this.ring;
      const scopeRing = this.scopeRing;
      let scopeW = this.scopeW;
      let postPos = this.postPos;
      const postAcc = this.postAcc;

      // Drop-oldest safety net: skip forward to the newest RING_UNREAD_CAP
      // frames if the producer (or a slow consumer) left a backlog behind.
      if (sabMode) {
        const floor = Atomics.load(hdr, H_READ) | 0;
        if (((floor - rd) | 0) > 0) {
          rd = floor;
          cut = true;
        }
      }
      if (((wr - rd) | 0) > RING_UNREAD_CAP) {
        rd = (wr - RING_UNREAD_CAP) | 0;
        cut = true;
      }
      if (cut) {
        phase = 0;
        if (env > 0) quiet = OUT_FADE_SAMPLES;
        primed = false;
        starveWait = 0;
      }

      const minAvail = bypass ? 1 : 2;
      if (!primed) {
        const avail = (wr - rd) | 0;
        if (avail >= MIN_PREFILL_FRAMES || (avail >= minAvail && starveWait >= STARVE_TIMEOUT)) {
          primed = true;
          starveWait = 0;
        } else if (avail > 0) {
          starveWait += n;
        } else {
          starveWait = 0;
        }
      }

      for (let i = 0; i < n; i++) {
        if (gain < targetGain) {
          gain += GAIN_STEP;
          if (gain > targetGain) gain = targetGain;
        } else if (gain > targetGain) {
          gain -= GAIN_STEP;
          if (gain < targetGain) gain = targetGain;
        }

        let have = false;
        let l = 0;
        let r = 0;
        if (quiet > 0) {
          quiet--;
        } else if (primed) {
          if (bypass) {
            if (((wr - rd) | 0) > 0) {
              const idx = (rd & RING_MASK) << 1;
              l = ring[idx] * INV_I16;
              r = ring[idx + 1] * INV_I16;
              rd = (rd + 1) | 0;
              holdL = l;
              holdR = r;
              have = true;
              if (((wr - rd) | 0) <= 0) {
                primed = false;
                starveWait = 0;
              }
            } else {
              primed = false;
              starveWait = 0;
            }
          } else {
            // Linear interpolation at fractional input position `phase`
            // between ring[rd] and ring[rd + 1]; advance rd as phase wraps.
            while (phase >= 1) {
              if (((wr - rd) | 0) < 2) break;
              phase -= 1;
              rd = (rd + 1) | 0;
            }
            if (phase < 1 && ((wr - rd) | 0) >= 2) {
              const i0 = (rd & RING_MASK) << 1;
              const i1 = ((rd + 1) & RING_MASK) << 1;
              const aL = ring[i0] * INV_I16;
              const aR = ring[i0 + 1] * INV_I16;
              const bL = ring[i1] * INV_I16;
              const bR = ring[i1 + 1] * INV_I16;
              l = aL + (bL - aL) * phase;
              r = aR + (bR - aR) * phase;
              holdL = l;
              holdR = r;
              have = true;
              phase += step;
              while (phase >= 1) {
                if (((wr - rd) | 0) < 1) break;
                phase -= 1;
                rd = (rd + 1) | 0;
              }
              if (phase >= 1 || ((wr - rd) | 0) < 2) {
                primed = false;
                starveWait = 0;
              }
            } else {
              primed = false;
              starveWait = 0;
            }
          }
        }

        if (have) {
          env += ENV_STEP;
          if (env > 1) env = 1;
        } else {
          env -= ENV_STEP;
          if (env < 0) env = 0;
        }

        // While silent, hold the last signal value and let env ramp it to
        // zero, so an underrun or flush decays instead of stepping to 0.
        const g = env * gain;
        const oL = (have ? l : holdL) * g;
        const oR = (have ? r : holdR) * g;

        if (hasR) {
          outL[i] = oL;
          outR[i] = oR;
        } else {
          outL[i] = (oL + oR) * 0.5;
        }

        if (sabMode) {
          const si = (scopeW & SCOPE_MASK) << 1;
          scopeRing[si] = oL;
          scopeRing[si + 1] = oR;
          scopeW = (scopeW + 1) | 0;
        } else {
          const pi = postPos << 1;
          postAcc[pi] = oL;
          postAcc[pi + 1] = oR;
          postPos++;
          if (postPos >= SCOPE_POST_FRAMES) {
            this.port.postMessage({ type: 'scope', data: new Float32Array(postAcc) });
            postPos = 0;
          }
        }
      }

      this.gain = gain;
      this.env = env;
      this.holdL = holdL;
      this.holdR = holdR;
      this.rd = rd;
      this.phase = phase;
      this.quiet = quiet;
      this.primed = primed;
      this.starveWait = starveWait;

      if (sabMode) {
        // H_READ is an atomic-max read floor shared with the producer, so a
        // plain store could clobber a drop-oldest advance made mid-block.
        let cur = Atomics.load(hdr, H_READ) | 0;
        while (((rd - cur) | 0) > 0) {
          const prev = Atomics.compareExchange(hdr, H_READ, cur, rd);
          if (prev === cur) break;
          cur = prev | 0;
        }
        if (scopeW !== this.scopeW) {
          this.scopeW = scopeW;
          Atomics.store(hdr, H_SCOPE_WRITE, scopeW);
        }
      } else {
        this.postPos = postPos;
      }
      return true;
    }
  }

  registerProcessor(PROCESSOR_NAME, TetraAudioProcessor);
}

/* ------------------------------------------------------------------ */
/* Main thread side                                                    */
/* ------------------------------------------------------------------ */

function clampVolume(v) {
  const x = Number(v);
  if (!Number.isFinite(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function moduleUrl() {
  try {
    return new URL('./audio-worklet.js', import.meta.url).href;
  } catch (_) {
    return null;
  }
}

function isI16(src) {
  return src instanceof Int16Array || Object.prototype.toString.call(src) === '[object Int16Array]';
}

function acceptsSamples(src) {
  return isI16(src) || Array.isArray(src);
}

function copyFrames(src, startFrame, frames) {
  const out = new Int16Array(frames * 2);
  const start = startFrame * 2;
  if (isI16(src)) {
    out.set(src.subarray(start, start + frames * 2));
  } else {
    for (let i = 0; i < frames * 2; i++) out[i] = src[start + i] | 0;
  }
  return out;
}

function localScopePush(st, src, frames) {
  const ring = st.localScope;
  const g = st.muted ? 0 : st.volume * st.volume; // match playback gain
  let w = st.localWrite;
  for (let f = 0; f < frames; f++) {
    const s = f << 1;
    const d = (w & SCOPE_MASK) << 1;
    ring[d] = src[s] * INV_I16 * g;
    ring[d + 1] = src[s + 1] * INV_I16 * g;
    w = (w + 1) | 0;
  }
  st.localWrite = w;
}

/* Advance the shared read floor without ever moving it backwards. Both the
 * producer (drop-oldest cap) and the consumer (frames consumed) raise it, so
 * the update is an atomic max via compareExchange. */
function raiseReadFloor(hdr, floor) {
  let cur = Atomics.load(hdr, H_READ) | 0;
  while (((floor - cur) | 0) > 0) {
    const prev = Atomics.compareExchange(hdr, H_READ, cur, floor);
    if (prev === cur) break;
    cur = prev | 0;
  }
}

function sabPush(st, src, frames) {
  const hdr = st.hdr;
  const ring = st.ring;
  const rd = Atomics.load(hdr, H_READ) | 0;
  let wr = st.writePos | 0;
  // Keep only the newest RING_UNREAD_CAP frames of a large burst.
  let skip = 0;
  if (frames > RING_UNREAD_CAP) skip = frames - RING_UNREAD_CAP;
  let count = frames - skip;
  const free = (RING_FRAMES - ((wr - rd) | 0)) | 0;
  if (free <= 0) return;
  if (count > free) {
    const extra = count - free; // keep the newest frames that fit
    skip += extra;
    count -= extra;
  }
  if (count <= 0) return;
  const fast = isI16(src);
  for (let f = 0; f < count; f++) {
    const d = ((wr + f) & RING_MASK) << 1;
    const s = (skip + f) << 1;
    ring[d] = fast ? src[s] : src[s] | 0;
    ring[d + 1] = fast ? src[s + 1] : src[s + 1] | 0;
  }
  wr = (wr + count) | 0;
  st.writePos = wr;
  // Publish frames before moving any read boundary past them.
  Atomics.store(hdr, H_WRITE, wr);
  const floor = (wr - RING_UNREAD_CAP) | 0;
  if (((floor - rd) | 0) > 0) raiseReadFloor(hdr, floor);
}

function postChunk(st, src, frames) {
  if (!st.node) return;
  let skip = 0;
  if (frames > RING_UNREAD_CAP) skip = frames - RING_UNREAD_CAP;
  const copy = copyFrames(src, skip, frames - skip);
  try {
    st.node.port.postMessage({ type: 'push', data: copy });
  } catch (_) {
    /* channel closed */
  }
}

function queuePending(st, src, frames) {
  let skip = 0;
  if (frames > RING_UNREAD_CAP) skip = frames - RING_UNREAD_CAP;
  const count = frames - skip;
  while (st.pending.length && st.pendingFrames + count > RING_UNREAD_CAP) {
    const old = st.pending.shift();
    st.pendingFrames -= old.length >> 1;
  }
  const copy = copyFrames(src, skip, count);
  st.pending.push(copy);
  st.pendingFrames += count;
}

function push(st, src) {
  if (st.destroyed || !acceptsSamples(src)) return;
  const len = src.length;
  const frames = Math.floor(len / 2); // trailing odd element is ignored
  if (!(frames > 0)) return;

  if (st.degraded) {
    localScopePush(st, src, frames);
    return;
  }
  // A suspended/interrupted AudioContext never drains the ring, so anything
  // pushed now would replay as stale audio on resume. Drop it.
  if (!st.ctx || st.ctx.state !== 'running') return;
  if (st.sab && st.hdr && st.ring) {
    sabPush(st, src, frames);
    return;
  }
  if (st.ready && st.node) {
    postChunk(st, src, frames);
  } else {
    queuePending(st, src, frames);
  }
}

function flush(st) {
  if (st.destroyed) return;
  if (st.degraded) {
    st.localScope.fill(0);
    st.localWrite = 0;
    return;
  }
  if (st.sab && st.hdr) {
    // Record the boundary first, lift the read floor, then bump the epoch the
    // worklet polls.
    const wr = st.writePos | 0;
    Atomics.store(st.hdr, H_FLUSH_AT, wr);
    raiseReadFloor(st.hdr, wr);
    Atomics.add(st.hdr, H_FLUSH_EPOCH, 1);
  }
  st.pending.length = 0;
  st.pendingFrames = 0;
  if (!st.sab && st.node && st.ready) {
    try {
      st.node.port.postMessage({ type: 'flush' });
    } catch (_) {
      /* channel closed */
    }
  }
}

function setVolume(st, v) {
  if (st.destroyed) return;
  const x = clampVolume(v);
  st.volume = x;
  const q = Math.round(x * x * 65536); // squared: perceptual, linear at 0 and 1
  if (st.sab && st.hdr) {
    Atomics.store(st.hdr, H_VOL, q);
  }
  if (st.node && st.ready && !st.sab) {
    try {
      st.node.port.postMessage({ type: 'volume', value: q });
    } catch (_) {
      /* channel closed */
    }
  }
}

function setMuted(st, b) {
  if (st.destroyed) return;
  const m = b ? 1 : 0;
  st.muted = !!b;
  if (st.sab && st.hdr) {
    Atomics.store(st.hdr, H_MUTE, m);
  }
  if (st.node && st.ready && !st.sab) {
    try {
      st.node.port.postMessage({ type: 'mute', value: m });
    } catch (_) {
      /* channel closed */
    }
  }
}

function closeCtx(st) {
  const ctx = st.ctx;
  st.ctx = null;
  if (ctx && typeof ctx.close === 'function') {
    try {
      const p = ctx.close();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {
      /* already closed */
    }
  }
}

function detachNode(st) {
  const node = st.node;
  st.node = null;
  st.ready = false;
  if (node) {
    try {
      node.port.onmessage = null;
    } catch (_) {}
    try {
      node.onprocessorerror = null;
      node.disconnect();
    } catch (_) {}
  }
}

function degrade(st) {
  if (st.degraded) return;
  st.degraded = true;
  detachNode(st);
  closeCtx(st);
  st.pending.length = 0;
  st.pendingFrames = 0;
}

function sendFallbackControls(st) {
  if (!st.node || st.sab) return;
  try {
    st.node.port.postMessage({
      type: 'volume',
      value: Math.round(st.volume * st.volume * 65536),
    });
    st.node.port.postMessage({ type: 'mute', value: st.muted ? 1 : 0 });
  } catch (_) {}
}

function onWorkletMessage(st, msg) {
  if (st.destroyed || !msg || typeof msg !== 'object') return;
  if (msg.type === 'scope' && msg.data && msg.data.length) {
    const d = msg.data;
    const frames = Math.floor(d.length / 2);
    const ring = st.localScope;
    let w = st.localWrite;
    for (let f = 0; f < frames; f++) {
      const s = f << 1;
      const di = (w & SCOPE_MASK) << 1;
      ring[di] = d[s];
      ring[di + 1] = d[s + 1];
      w = (w + 1) | 0;
    }
    st.localWrite = w;
  }
}

function buildNode(st) {
  const ctx = st.ctx;
  if (!ctx) return false;
  const processorOptions = st.sab
    ? { sab: st.sab }
    : {
        sab: null,
        volumeQ16: Math.round(st.volume * st.volume * 65536),
        muted: st.muted ? 1 : 0,
      };
  const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
    numberOfInputs: 0,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: 'explicit',
    channelInterpretation: 'speakers',
    processorOptions,
  });
  node.port.onmessage = (ev) => onWorkletMessage(st, ev.data);
  node.onprocessorerror = () => onProcessorError(st);
  node.connect(ctx.destination);
  st.node = node;
  st.ready = true;
  st.reconnectAttempts = 0;
  return true;
}

function onProcessorError(st) {
  if (st.destroyed) return;
  detachNode(st);
  if (!st.ctx) {
    degrade(st);
    return;
  }
  if (st.reconnectAttempts >= 3) {
    degrade(st);
    return;
  }
  st.reconnectAttempts++;
  clearTimeout(st.reconnectTimer);
  st.reconnectTimer = setTimeout(() => {
    st.reconnectTimer = 0;
    if (st.destroyed || !st.ctx) return;
    try {
      buildNode(st);
      if (!st.sab) {
        sendFallbackControls(st);
        for (const chunk of st.pending) {
          if (!st.node) break;
          try {
            st.node.port.postMessage({ type: 'push', data: chunk });
          } catch (_) {}
        }
        st.pending.length = 0;
        st.pendingFrames = 0;
      }
    } catch (_) {
      degrade(st);
    }
  }, 200);
}

async function setupWorklet(st) {
  const ctx = st.ctx;
  if (!ctx || st.destroyed || st.degraded) return;
  const url = moduleUrl();
  let loaded = false;
  if (url) {
    try {
      await ctx.audioWorklet.addModule(url);
      loaded = true;
    } catch (_) {
      loaded = false;
    }
  }
  if (!loaded && url) {
    // Retry from a blob URL in case the static server's module fetch tripped.
    try {
      const res = await fetch(url);
      if (res && res.ok) {
        const code = await res.text();
        const blobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        try {
          await ctx.audioWorklet.addModule(blobUrl);
          loaded = true;
        } finally {
          setTimeout(() => {
            try {
              URL.revokeObjectURL(blobUrl);
            } catch (_) {}
          }, 1000);
        }
      }
    } catch (_) {
      loaded = false;
    }
  }
  if (st.destroyed || st.ctx !== ctx) return;
  if (!loaded) {
    degrade(st);
    return;
  }
  try {
    buildNode(st);
  } catch (_) {
    // A SAB that reached the constructor but failed to clone into the worklet
    // drops us cleanly to the MessagePort path.
    if (st.sab) {
      st.sab = null;
      st.hdr = null;
      st.ring = null;
      st.scopeRing = null;
      try {
        buildNode(st);
      } catch (_) {
        degrade(st);
        return;
      }
    } else {
      degrade(st);
      return;
    }
  }
  if (st.destroyed) return;
  if (!st.sab) {
    sendFallbackControls(st);
    const pending = st.pending;
    st.pending = [];
    st.pendingFrames = 0;
    for (const chunk of pending) {
      if (!st.node) break;
      try {
        st.node.port.postMessage({ type: 'push', data: chunk });
      } catch (_) {}
    }
  }
}

function resumeAudio(st) {
  if (st.destroyed) return Promise.resolve(false);
  const ctx = st.ctx;
  if (ctx) {
    try {
      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        // Drop anything queued before/during suspension so the first audible
        // sound after resume is fresh, never a stale boot backlog.
        flush(st);
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch (_) {}
  }
  const init = st.initPromise || Promise.resolve();
  return init
    .then(() => {
      if (st.destroyed || !st.ctx) return false;
      if (st.ctx.state === 'running') return !!st.node;
      try {
        flush(st);
        return Promise.resolve(st.ctx.resume()).then(
          () => !!(st.ctx && st.ctx.state === 'running' && st.node),
          () => false
        );
      } catch (_) {
        return false;
      }
    })
    .then(
      (v) => !!v,
      () => false
    );
}

function finalizeDestroy(st) {
  st.destroyTimer = 0;
  detachNode(st);
  closeCtx(st);
  st.sab = null;
  st.hdr = null;
  st.ring = null;
  st.scopeRing = null;
  st.scope = null;
}

function destroyAudio(st) {
  if (st.destroyed) return;
  st.destroyed = true;
  if (st.raf) {
    try {
      cancelAnimationFrame(st.raf);
    } catch (_) {}
    st.raf = 0;
  }
  clearTimeout(st.reconnectTimer);
  st.reconnectTimer = 0;
  removeGestureListeners(st);
  st.pending.length = 0;
  st.pendingFrames = 0;

  // Fade to zero before disconnecting so destroying during playback is silent.
  const ctx = st.ctx;
  const live = !!(ctx && ctx.state === 'running' && st.node && st.ready);
  if (st.sab && st.hdr) {
    try {
      Atomics.store(st.hdr, H_VOL, 0);
    } catch (_) {}
  }
  if (st.node && st.ready && !st.sab) {
    try {
      st.node.port.postMessage({ type: 'volume', value: 0 });
    } catch (_) {}
  }
  if (live) {
    st.destroyTimer = setTimeout(() => finalizeDestroy(st), 40);
  } else {
    finalizeDestroy(st);
  }
}

function addGestureListeners(st) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const onGesture = () => {
    if (st.destroyed || st.degraded || !st.ctx) return;
    const ctx = st.ctx;
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      // Flush before resume so nothing queued while suspended survives.
      flush(st);
      try {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {}
    }
  };
  const types = ['pointerdown', 'keydown', 'touchend'];
  for (const type of types) {
    try {
      window.addEventListener(type, onGesture, { capture: true, passive: true });
      st.gestureListeners.push([type, onGesture]);
    } catch (_) {}
  }
}

function removeGestureListeners(st) {
  if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') {
    st.gestureListeners.length = 0;
    return;
  }
  for (const [type, fn] of st.gestureListeners) {
    try {
      window.removeEventListener(type, fn, { capture: true });
    } catch (_) {}
  }
  st.gestureListeners.length = 0;
}

/* ------------------------------------------------------------------ */
/* Oscilloscope                                                        */
/* ------------------------------------------------------------------ */

function initScope(scopeCanvas) {
  if (!scopeCanvas || typeof scopeCanvas.getContext !== 'function') return null;
  let c2d = null;
  try {
    c2d = scopeCanvas.getContext('2d', { alpha: false });
  } catch (_) {
    c2d = null;
  }
  if (!c2d) return null;
  return {
    canvas: scopeCanvas,
    ctx: c2d,
    buf: new Float32Array(SCOPE_COPY_FRAMES * 2),
    lastCssW: 0,
    lastCssH: 0,
    lastBw: 0,
    lastBh: 0,
    unconstrained: false,
  };
}

function fillScopeBuf(st) {
  const buf = st.scope.buf;
  const n = SCOPE_COPY_FRAMES;
  const useSab = !!(st.sab && st.hdr && st.scopeRing && !st.degraded);
  const ring = useSab ? st.scopeRing : st.localScope;
  const w = useSab ? Atomics.load(st.hdr, H_SCOPE_WRITE) | 0 : st.localWrite | 0;
  const base = (w - n) | 0;
  for (let i = 0; i < n; i++) {
    const idx = ((base + i) & SCOPE_MASK) << 1;
    buf[i << 1] = ring[idx];
    buf[(i << 1) + 1] = ring[idx + 1];
  }
}

function sizeScopeCanvas(sc) {
  const canvas = sc.canvas;
  const cw = canvas.clientWidth || 0;
  const ch = canvas.clientHeight || 0;
  let bw = 0;
  let bh = 0;
  if (cw > 0 && ch > 0) {
    const dpr = Math.min(
      3,
      Math.max(1, (typeof window !== 'undefined' && window.devicePixelRatio) || 1)
    );
    if (sc.unconstrained) {
      bw = cw;
      bh = ch;
    } else {
      // Detect an unstyled canvas whose CSS box follows its backing store: if
      // the client size equals the backing we just set (and differed before),
      // scaling by DPR would grow forever. Pin to 1x.
      if (
        sc.lastBw &&
        cw === sc.lastBw &&
        sc.lastCssW &&
        cw !== sc.lastCssW &&
        sc.lastBw !== sc.lastCssW
      ) {
        sc.unconstrained = true;
        bw = sc.lastCssW;
        bh = sc.lastCssH;
        sc.lastBw = 0;
        sc.lastBh = 0;
      } else {
        bw = Math.max(1, Math.round(cw * dpr));
        bh = Math.max(1, Math.round(ch * dpr));
      }
      sc.lastCssW = cw;
      sc.lastCssH = ch;
    }
  } else {
    bw = canvas.width | 0;
    bh = canvas.height | 0;
    if (!(bw > 0 && bh > 0)) return null;
  }
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
    sc.lastBw = bw;
    sc.lastBh = bh;
  }
  return { w: bw, h: bh };
}

function drawScope(st) {
  const sc = st.scope;
  if (!sc) return;
  const size = sizeScopeCanvas(sc);
  if (!size) return;
  const W = size.w;
  const H = size.h;
  const ctx = sc.ctx;
  const buf = sc.buf;
  fillScopeBuf(st);

  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;

  // Device-pixel space, identity transform: no scaling blur.
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#05070d';
  ctx.fillRect(0, 0, W, H);

  const laneH = H / 2;
  const pad = Math.max(4 * dpr, laneH * 0.12);
  const amp = Math.max(2, laneH / 2 - pad);
  const centerL = laneH / 2;
  const centerR = laneH + laneH / 2;

  // Zero lines and lane divider at pixel centres so 1px strokes stay crisp.
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(120,150,200,0.14)';
  ctx.beginPath();
  const zl = Math.round(centerL) + 0.5;
  const zr = Math.round(centerR) + 0.5;
  ctx.moveTo(0, zl);
  ctx.lineTo(W, zl);
  ctx.moveTo(0, zr);
  ctx.lineTo(W, zr);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(120,150,200,0.22)';
  ctx.beginPath();
  const dv = Math.round(laneH) + 0.5;
  ctx.moveTo(0, dv);
  ctx.lineTo(W, dv);
  ctx.stroke();

  // Trigger on a rising zero crossing of the left channel for a stable trace.
  let trig = 0;
  for (let i = 1; i <= SCOPE_TRIGGER_SPAN; i++) {
    const a = buf[(i - 1) << 1];
    const b = buf[i << 1];
    if (a <= 0 && b > 0) {
      trig = i;
      break;
    }
  }

  // Auto level: keep quiet registers visible, cap boost so silence stays flat.
  let peak = 0;
  const end = trig + SCOPE_DRAW_FRAMES;
  for (let i = trig; i < end; i++) {
    const a = buf[i << 1];
    const b = buf[(i << 1) + 1];
    const aa = a < 0 ? -a : a;
    const bb = b < 0 ? -b : b;
    if (aa > peak) peak = aa;
    if (bb > peak) peak = bb;
  }
  const norm = peak > 0.002 ? Math.min(4, 0.92 / Math.max(peak, 0.23)) : 4;

  const lw = Math.max(1, Math.round(dpr));
  const yOff = lw % 2 === 1 ? 0.5 : 0; // pixel-centre snap for odd widths
  const inset = Math.max(1, Math.ceil(lw / 2));
  const spanX = Math.max(1, W - inset * 2);
  const yLo = lw;
  const yHi = H - lw;

  const drawChannel = (ch, color, center) => {
    ctx.beginPath();
    for (let i = 0; i < SCOPE_DRAW_FRAMES; i++) {
      let v = buf[((trig + i) << 1) + ch] * norm;
      if (v > 1) v = 1;
      else if (v < -1) v = -1;
      const x = inset + (i * spanX) / (SCOPE_DRAW_FRAMES - 1);
      let y = center - v * amp;
      if (y < yLo) y = yLo;
      else if (y > yHi) y = yHi;
      y = Math.round(y) + yOff;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.2;
    ctx.lineWidth = lw * 3.2;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = lw;
    ctx.stroke();
  };

  drawChannel(0, '#5cf2d6', centerL);
  drawChannel(1, '#ffb454', centerR);

  if (H >= 56 && W >= 60) {
    const fs = Math.max(9, Math.round(9 * dpr));
    ctx.font = '600 ' + fs + 'px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'top';
    ctx.fillStyle = 'rgba(200,220,255,0.42)';
    ctx.fillText('L', Math.round(6 * dpr), Math.round(5 * dpr));
    ctx.fillText('R', Math.round(6 * dpr), Math.round(laneH + 5 * dpr));
  }
  ctx.globalAlpha = 1;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export function createAudio(scopeCanvas) {
  const st = {
    destroyed: false,
    degraded: false,
    ctx: null,
    node: null,
    ready: false,
    sab: null,
    hdr: null,
    ring: null,
    scopeRing: null,
    writePos: 0,
    volume: 1,
    muted: false,
    pending: [],
    pendingFrames: 0,
    localScope: new Float32Array(SCOPE_FRAMES * 2),
    localWrite: 0,
    scope: initScope(scopeCanvas),
    raf: 0,
    initPromise: null,
    reconnectTimer: 0,
    reconnectAttempts: 0,
    destroyTimer: 0,
    gestureListeners: [],
  };

  // Shared lock-free transport, when the page is cross-origin isolated.
  try {
    if (
      typeof SharedArrayBuffer === 'function' &&
      typeof Atomics === 'object' &&
      Atomics &&
      typeof Atomics.store === 'function'
    ) {
      const sab = new SharedArrayBuffer(SAB_BYTES);
      const hdr = new Int32Array(sab, 0, HEADER_INTS);
      Atomics.store(hdr, H_VOL, 65536);
      Atomics.store(hdr, H_MUTE, 0);
      st.sab = sab;
      st.hdr = hdr;
      st.ring = new Int16Array(sab, SAMPLE_OFFSET, RING_FRAMES * 2);
      st.scopeRing = new Float32Array(sab, SCOPE_OFFSET, SCOPE_FRAMES * 2);
    }
  } catch (_) {
    st.sab = null;
    st.hdr = null;
    st.ring = null;
    st.scopeRing = null;
  }

  const AC =
    typeof window !== 'undefined'
      ? window.AudioContext || window.webkitAudioContext
      : typeof AudioContext !== 'undefined'
        ? AudioContext
        : undefined;

  if (typeof AC === 'function') {
    try {
      st.ctx = new AC({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    } catch (_) {
      try {
        st.ctx = new AC();
      } catch (_) {
        st.ctx = null;
      }
    }
  }

  if (!st.ctx || !st.ctx.audioWorklet || typeof AudioWorkletNode !== 'function') {
    degrade(st);
    st.initPromise = Promise.resolve();
  } else {
    addGestureListeners(st);
    st.initPromise = setupWorklet(st).catch(() => {
      degrade(st);
    });
  }

  if (st.scope && typeof requestAnimationFrame === 'function') {
    const tick = () => {
      if (st.destroyed) return;
      st.raf = requestAnimationFrame(tick);
      try {
        drawScope(st);
      } catch (_) {
        /* keep the loop alive */
      }
    };
    st.raf = requestAnimationFrame(tick);
  }

  return {
    resume() {
      return resumeAudio(st);
    },
    push(samples) {
      push(st, samples);
    },
    flush() {
      flush(st);
    },
    setVolume(v) {
      setVolume(st, v);
    },
    setMuted(b) {
      setMuted(st, b);
    },
    destroy() {
      destroyAudio(st);
    },
  };
}
