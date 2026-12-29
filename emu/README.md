# Tetrachromatic Blood Emulator (`emu/`)

Pure zero-`unsafe` Blood (`0.0.19`) Game Boy & Game Boy Color (`ModRetro Chromatic`) emulation core, formal verification suite, native `pkg/tui` time-travel debugger, 38.7 KB gzipped WebAssembly browser showcase, and 226k+ FPS headless deterministic RL gym.

## Workspace Layout

| Package | Path | Purpose |
| --- | --- | --- |
| `gb_core` | `emu/core/` | Zero-`unsafe`, `caps: []` cycle-accurate DMG + CGB hardware core (SM83 CPU, dot-accurate PPU + ModRetro Chromatic FPGA color matrices, 4-channel APU + stereo HPF resampler, Timer/DIV/TAC, Bus/OAM DMA/CGB GDMA+HDMA, MBC1/1M/2/3+RTC/5, 512-opcode disassembler, zero-alloc rewind ring) |
| `gb_verify` | `emu/verify/` | `pkg/verify` formal state-machine model checks & `std.Tape` shrinking property tests (51/51 passing) |
| `gb_cli` | `emu/cli/` | Parallel 16-core Blargg, Mooneye, acid2, and scripted homebrew runner with PNG/WAV exporters |
| `gb_tui` | `emu/tui/` | Native `pkg/tui` truecolor half-block LCD viewer + 300-frame time-travel debugger (CPU/Disasm, PPU/Palettes/OAM, VRAM/Tilemap/Hex) |
| `gb_wasm` | `emu/wasm/` + `emu/web/` | `39,631 B` (`38.7 KB`) gzipped `wasm32-unknown-unknown` build + playable WebGL2 Chromatic LCD / AudioWorklet / rewind / debugger studio |
| `gb_gym` | `emu/gym/` | Multi-core `PoolTasks` C-ABI headless RL gym (`--emit cdylib --emit-header`) + zero-copy NumPy/ctypes Python bindings (`emu/gym/python/`) |

## Verified Hardware Accuracy

Run `./scripts/fetch-test-roms.sh` to download the pinned `game-boy-test-roms-v7.0.zip` archive into gitignored `emu/test-roms/`.

| Suite | Result |
| --- | --- |
| Blargg (`cpu_instrs`, `instr_timing`, `mem_timing`, `mem_timing-2`, `dmg_sound`, `cgb_sound`, `halt_bug`, `interrupt_time`, `oam_bug`) | **50 / 50 (100%)** |
| Mooneye DMG-ABC Acceptance | **66 / 66 (100%)** |
| Mooneye Emulator-Only Mappers (`mbc1`, `mbc2`, `mbc5`) | **28 / 28 (100%)** |
| `dmg-acid2`, `cgb-acid2`, `mbc3-tester`, `rtc3test` | **100% pixel-exact** |
| SameSuite CGB (bonus) | **24 / 78** (APU 20/70) |
| Homebrew (`roms/kits-way-home.gbc`, `roms/signal-lost.gb`) | Boot, cutscenes, gameplay, CGB double speed, audio, SRAM, WRAM hooks verified |
| Blood Workspace Tests (`core`, `verify`, `cli`, `tui`, `wasm`, `gym`) | **503 / 503** (`0` lint findings) |

## Verified Headless RL Gym Throughput (16-core PGO, N=256)

| Runtime | ROM | Headless FPS | Skip-4 Obs FPS | Full 160x144 Render FPS |
| --- | --- | ---: | ---: | ---: |
| Native Blood (`gb_gym`) | `kits-way-home.gbc` | **226,565** | **112,130** | **40,337** |
| Native Blood (`gb_gym`) | `signal-lost.gb` | **138,883** | **87,402** | **37,751** |
| Python (`tetrachromatic_gym`) | `kits-way-home.gbc` | **156,095** | **91,235** | **51,179** |
| Python (`tetrachromatic_gym`) | `signal-lost.gb` | **95,173** | **75,996** | **49,337** |

## Quickstart

Run commands from `emu/`:

```bash
# Check, test, and lint all 6 Blood packages
blood check && blood test && blood lint gb_core gb_verify gb_cli gb_tui gb_wasm gb_gym

# Build and run the native TUI time-travel debugger
blood build gb_tui.main --opt 3 --lto thin -o build/gb_tui
./build/gb_tui ../roms/kits-way-home.gbc

# Build the CLI test runner and execute suites
blood build gb_cli.main --opt 3 --lto thin -o build/gb_cli
./scripts/fetch-test-roms.sh
./build/gb_cli suite test-roms/mooneye-test-suite/emulator-only --kind mooneye

# Rebuild tiny WebAssembly module (<40 KB gzipped) and launch the playable web showcase
BLOOD_CPU=-mno-simd128 blood build gb_wasm --target wasm32-unknown-unknown --emit cdylib --opt 3 --lto thin -o web/chromatic.wasm
python3 web/serve.py

# Build the C-ABI shared library and run the Python RL gym tests & benchmark
blood build gb_gym.gym_abi_version --emit cdylib --emit-header build/gb_gym.h --opt 3 --lto thin -o build/libgb_gym.so
python3 gym/python/test_gym.py
python3 gym/python/benchmark_gym.py
```
