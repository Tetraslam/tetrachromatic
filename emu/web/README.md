# Chromatic web studio

Run `python3 emu/web/serve.py` from the repository root and open
<http://127.0.0.1:8000/emu/web/>. Pass a different port as the first argument
if needed. The server binds `127.0.0.1`, returns 403 unless the `Host` names
localhost (`localhost`, `127.0.0.1`, `[::1]`; port optional), and sends CSP,
COOP/COEP (for the `SharedArrayBuffer` audio ring), CORP, `nosniff` and
`no-referrer` headers. It only exposes the player and the two bundled
cartridges; open the page through it, not `index.html` from disk.

The player renders with WebGL2 and falls back to Canvas2D when WebGL2 is
unavailable or its context cannot be restored, keeping the last frame across
resizes and restores. The Grid switch controls all LCD effects (subpixel
triad, pixel gaps, scanlines, bloom) and the 2D grid overlay; off is an exact
RGB preview.

## Rebuild and verify

Run from `emu/` with Blood 0.0.19, Node and gzip. The workspace must include
`"wasm"` alongside `"core"`.

```sh
blood check gb_wasm && blood test gb_wasm && blood lint gb_wasm
BLOOD_CPU=-mno-simd128 blood build gb_wasm --target wasm32-unknown-unknown --emit cdylib \
  --opt 3 --lto thin -o web/chromatic.wasm
wc -c < web/chromatic.wasm
test "$(gzip -9 -c web/chromatic.wasm | wc -c)" -lt 200000
```

The smoke test replays ten frames from a saved state for each cartridge.
It compares every state byte, pixel and PCM sample, then exercises the
debugger and save RAM. Both cartridges produce a brief power-on transient.
After that, Kit's title plays audio while Signal Lost stays silent.

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const wasm = await WebAssembly.compile(readFileSync('web/chromatic.wasm'))
for (const name of ['kits-way-home.gbc', 'signal-lost.gb']) {
  const e = (await WebAssembly.instantiate(wasm, {})).exports
  e.__wasm_call_ctors?.()
  assert.equal(e.gb_abi_version(), 1)
  const cart = readFileSync('../roms/' + name)
  const alloc = n => e.blood_alloc(n, 16) >>> 0
  const size = e.gb_state_size()
  const state = alloc(size), rom = alloc(cart.length)
  const fb = alloc(23040 * 4), pcm = alloc(4096 * 2), scratch = alloc(65536 * 4)
  const bytes = (p, n) => new Uint8Array(e.memory.buffer, p, n)
  const machine = [state, 1, rom, cart.length]
  bytes(rom, cart.length).set(cart)
  assert.equal(e.gb_init(...machine, 255), 0)
  function step(buttons = 0) {
    const n = e.gb_step_frame(...machine, buttons, 1, 0, fb, 23040, pcm, 4096)
    assert(n > 0 && n <= 4096 && n % 2 === 0)
    return new Int16Array(e.memory.buffer, pcm, n).slice()
  }
  const screen = () => new Uint32Array(e.memory.buffer, fb, 23040)
  const snapshot = () => [bytes(state, size).slice(), screen().slice()]
  const replay = () => {
    const audio = Array.from({length: 10}, (_, i) => step(i === 5 ? 16 : 0))
    return [...snapshot(), audio]
  }
  function verifyReplay() {
    const [start, pixels] = snapshot()
    const result = replay()
    bytes(state, size).set(start)
    screen().set(pixels)
    assert.deepEqual(replay(), result)
    return result
  }
  const result = verifyReplay()
  let nonzero = 0, samples = 0
  for (const chunk of result[2]) {
    samples += chunk.length
    for (const sample of chunk) if (sample) nonzero++
  }
  const lit = () => screen().filter(p => (p & 0xffffff) !== 0).length
  const atTen = lit()
  assert(nonzero > 0)
  let peak = 0
  for (let i = 10; i < 360; i++) {
    const chunk = step(i === 250 ? 128 : 0)
    for (const sample of chunk) peak = Math.max(peak, Math.abs(sample))
  }
  if (name.endsWith('.gbc')) assert(peak > 8000)
  else assert.equal(peak, 0)
  assert(screen().every(p => p >>> 24 === 255))
  assert(lit() > 0 && new Set(screen()).size > 1)
  const litAt360 = lit()
  verifyReplay()
  assert(lit() > 0)
  assert(e.gb_get_regs(state, 1, scratch, 20) >= 0)
  const pc = new Uint32Array(e.memory.buffer, scratch, 20)[5]
  const len = e.gb_debug_disasm_at(...machine, pc, scratch, 128)
  assert(len >= 1 && len <= 3 && bytes(scratch, 128)[0])
  assert.equal(e.gb_peek(...machine, 0x143), cart[0x143])
  for (const bank of [0, 1]) {
    assert(e.gb_debug_vram(state, 1, bank, 1, scratch, 24576) >= 0)
    assert(e.gb_debug_tilemap(state, 1, bank, 1, scratch, 65536) >= 0)
  }
  assert(e.gb_debug_oam(state, 1, scratch, 160) >= 0)
  assert(e.gb_debug_palettes(state, 1, 0, scratch, 64) >= 0)
  assert(new Uint32Array(e.memory.buffer, scratch, 64).every(p => p >>> 24 === 255))
  const save = e.gb_sram_export(state, 1, scratch, 131072)
  assert.equal(save, name.endsWith('.gbc') ? 8192 : 32768)
  assert(e.gb_sram_import(state, 1, scratch, save) >= 0)
  assert(e.gb_step_instruction(...machine, 0, 1, fb, 23040, pcm, 4096) >= 0)
  console.log({name, size, atTen, samples, nonzero, replay: true,
               litAt360, litAt370: lit(), peakAfterBoot: peak, save})
}
JS
```
