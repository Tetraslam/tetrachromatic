#!/usr/bin/env python3
"""Integration tests for the vectorised Game Boy gym (``tetrachromatic_gym``).

Run from anywhere::

    python3 -m unittest -v gym/python/test_gym.py
    python3 gym/python/test_gym.py

The tests exercise the real ``gym/libgb_gym.so`` against both bundled ROMs:
64 parallel envs, non-black RGBA frames, zero-copy observations and physical
WRAM, Kit's Way Home WRAM hooks, snapshot restore and exact replay.
Set ``TETRACHROMATIC_GYM_LIB`` to point at another build of the library.
"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import tetrachromatic_gym as tg  # noqa: E402

# ---------------------------------------------------------------- ROMs -------
ROM_NAMES = ("kits-way-home.gbc", "signal-lost.gb")


def find_rom_dir() -> Path:
    candidates: list[Path] = []
    env_dir = os.environ.get("TETRACHROMATIC_ROMS")
    if env_dir:
        candidates.append(Path(env_dir))
    # gym/python -> gym -> emu -> <tree>; roms sit next to emu/
    candidates.append(HERE.parents[2] / "roms")
    candidates.append(Path.cwd() / "roms")
    candidates.append(Path.cwd().parent / "roms")
    for cand in candidates:
        if all((cand / name).is_file() for name in ROM_NAMES):
            return cand
    raise unittest.SkipTest(
        f"ROMs {ROM_NAMES} not found in {[str(c) for c in candidates]}"
    )


ROM_DIR = find_rom_dir()
ROM_PATHS = {name: ROM_DIR / name for name in ROM_NAMES}

# ---------------------------------------------------------------- library ----
try:
    LIB = tg.load_library()
except FileNotFoundError as exc:
    raise unittest.SkipTest(str(exc)) from exc

IS_MOCK = hasattr(LIB, "gym_mock_marker")


def env_cls():
    return tg.VectorGameBoyEnv


# Kit's Way Home fixed-bank WRAM symbols (0xC000 + physical offset).
KIT_HEARTS = 0xCB60  # u8, MAX_HEARTS = 3
KIT_CUR_ACT = 0xCB5B  # u8, 0 = woods
KIT_ROOM_I = 0xC27E  # u8, 0 = starting room
KIT_KX = 0xC284  # int16 LE, sprite top-left x
KIT_KY = 0xC286  # int16 LE, sprite top-left y
KIT_WOOD = 0xCB1B  # u8, RTS wood
KIT_DEN_HP = 0xCB1C  # u8, RTS den hp
KIT_WON = 0xCB20  # u8, RTS won flag
KIT_LOST = 0xCB21  # u8, RTS lost flag
KIT_SYS_TIME = 0xC0A3  # u16 LE, GBDK VBlank frame counter


def _le16(raw: np.ndarray | bytes, offset: int) -> int:
    return int(raw[offset]) | (int(raw[offset + 1]) << 8)


def _kit_hooks(env: tg.VectorGameBoyEnv, idx: int = 0) -> dict[str, int]:
    def u8(addr: int) -> int:
        return int(env.read_wram(idx, addr, 1)[0])

    def u16(addr: int) -> int:
        raw = env.read_wram(idx, addr, 2)
        return int(raw[0]) | (int(raw[1]) << 8)

    return {
        "hearts": u8(KIT_HEARTS),
        "cur_act": u8(KIT_CUR_ACT),
        "room_i": u8(KIT_ROOM_I),
        "kx": u16(KIT_KX),
        "ky": u16(KIT_KY),
        "wood": u8(KIT_WOOD),
        "den_hp": u8(KIT_DEN_HP),
        "won": u8(KIT_WON),
        "lost": u8(KIT_LOST),
        "sys_time": u16(KIT_SYS_TIME),
    }


def _kit_enter_woods(env: tg.VectorGameBoyEnv, idx: int = 0) -> int:
    """Drive Kit from boot into Woods room 0; returns number of A taps used.

    Script (verified against the game source / PyBoy): wait 250 frames, tap
    START, wait 160 frames, then tap A every 200 frames until the intro ends.
    The typewriter consumes 7 A presses; checking the hooks after each tap
    keeps the test robust to one press landing during a text transition.
    """
    n = env.n_envs
    z = np.zeros(n, dtype=np.uint8)
    start = np.full(n, tg.BTN_START, dtype=np.uint8)
    a = np.full(n, tg.BTN_A, dtype=np.uint8)

    env.step(z, frames_per_step=250, render_last=False)
    env.step(start, frames_per_step=1, render_last=False)
    env.step(z, frames_per_step=160, render_last=False)
    taps = 0
    for _ in range(10):
        env.step(a, frames_per_step=1, render_last=False)
        env.step(z, frames_per_step=200, render_last=False)
        taps += 1
        hooks = _kit_hooks(env, idx)
        if hooks["kx"] == 32 and hooks["ky"] == 64:
            break
    return taps


class TestAbiMetadata(unittest.TestCase):
    def test_abi_version_and_layout(self) -> None:
        raw_lib = tg.load_library()
        self.assertEqual(int(raw_lib.gym_abi_version()), tg.ABI_VERSION)
        self.assertEqual(int(LIB.gym_abi_version()), 1)
        env_size = int(LIB.gym_env_size())
        wram_offset = int(LIB.gym_wram_offset())
        self.assertGreater(env_size, 0)
        self.assertEqual(env_size % 4, 0)
        self.assertLessEqual(wram_offset + tg.WRAM_SIZE, env_size)

        rom = ROM_PATHS["kits-way-home.gbc"]
        env = env_cls()(rom, n_envs=2)
        self.assertEqual(env.n_envs, 2)
        self.assertEqual(env.env_size, env_size)
        self.assertEqual(env.wram_offset, wram_offset)
        self.assertEqual(env.rom_bytes, rom.read_bytes())
        self.assertEqual(env.obs.shape, (2, tg.SCREEN_H, tg.SCREEN_W, 4))
        self.assertEqual(env.obs.dtype, np.uint8)
        self.assertEqual(env.wram.shape, (2, tg.WRAM_SIZE))
        self.assertEqual(env.wram.dtype, np.uint8)
        self.assertEqual(env.rewards.shape, (2,))
        self.assertEqual(env.rewards.dtype, np.float32)
        self.assertEqual(env.dones.shape, (2,))
        self.assertEqual(env.dones.dtype, np.uint8)

    def test_load_library_missing_path(self) -> None:
        with self.assertRaises(FileNotFoundError):
            tg.load_library("/nonexistent/path/libgb_gym.so")

    def test_construct_from_rom_bytes(self) -> None:
        rom = ROM_PATHS["signal-lost.gb"]
        env = env_cls()(rom.read_bytes(), n_envs=1)
        self.assertEqual(env.rom_path, None)
        self.assertEqual(env.rom_bytes, rom.read_bytes())


class TestZeroCopy(unittest.TestCase):
    def test_framebuffer_and_wram_views_alias_native(self) -> None:
        rom = ROM_PATHS["signal-lost.gb"]
        env = env_cls()(rom, n_envs=4, render_last=True)
        base = env._envs.ctypes.data
        self.assertEqual(env.wram.ctypes.data, base + env.wram_offset)
        self.assertTrue(np.shares_memory(env.wram, env._envs))
        for i in range(4):
            self.assertEqual(
                env.wram[i].ctypes.data,
                base + i * env.env_size + env.wram_offset,
            )
            self.assertTrue(np.shares_memory(env.wram[i], env._envs))
        # Observation aliases a single preallocated RGBA u32 buffer.
        obs_u32 = env._obs_u32
        obs = env.obs
        self.assertEqual(obs.ctypes.data, obs_u32.ctypes.data)
        self.assertTrue(np.shares_memory(obs, obs_u32))
        self.assertEqual(obs.strides, (92160, 640, 4, 1))
        self.assertEqual(obs.flags.c_contiguous, True)

        actions = np.array([0, 1, 2, 3], dtype=np.uint8)
        out = env.step(actions, frames_per_step=1, render_last=True)
        self.assertIs(out, env.obs)
        self.assertEqual(out.ctypes.data, obs_u32.ctypes.data)

        # WRAM is a writable live view: writing through it hits native memory.
        old = int(env.wram[2, 0x1234])
        env.wram[2, 0x1234] = 0xA5
        self.assertEqual(int(env._envs[2, env.wram_offset + 0x1234]), 0xA5)
        env.wram[2, 0x1234] = old

        # View stays alive after dropping the wrapper reference.
        view = env.wram[1].copy()
        self.assertEqual(view.shape, (tg.WRAM_SIZE,))
        del env


@unittest.skipIf(IS_MOCK, "mock library does not execute ROMs")
class TestBothRoms64Parallel(unittest.TestCase):
    def _run_rom(self, rom_name: str) -> None:
        rom = ROM_PATHS[rom_name]
        env = env_cls()(rom, n_envs=64, render_last=True)
        self.assertEqual(env.obs.shape, (64, 144, 160, 4))
        self.assertEqual(env.wram.shape, (64, 32768))

        # Run 250 frames headless, rendering only the final frame.
        zeros = np.zeros(64, dtype=np.uint8)
        obs = env.step(zeros, frames_per_step=250, render_last=True)
        self.assertIs(obs, env.obs)
        self.assertEqual(obs.dtype, np.uint8)
        self.assertEqual(obs.shape, (64, 144, 160, 4))

        # Every env rendered a non-black frame with opaque alpha.
        rgb_nonblack = np.any(obs[..., :3] != 0, axis=(1, 2, 3))
        self.assertTrue(
            bool(rgb_nonblack.all()),
            f"{rom_name}: {int((~rgb_nonblack).sum())}/64 envs rendered black",
        )
        self.assertTrue(
            bool(np.all(obs[..., 3] == 255)),
            f"{rom_name}: rendered frame has non-opaque alpha",
        )
        # Frames are identical across envs for identical actions & reset state.
        self.assertTrue(np.array_equal(obs[0], obs[63]))
        # All 64 envs did some memory work.
        self.assertTrue(bool(env.wram[:, :0x1000].any()))

        # Per-env zero-copy pointers.
        base = env._envs.ctypes.data
        for i in (0, 17, 63):
            self.assertEqual(
                env.wram[i].ctypes.data,
                base + i * env.env_size + env.wram_offset,
            )
            self.assertTrue(np.shares_memory(env.wram[i], env._envs))

        # Reset one env: only that lane changes; the other 63 stay untouched.
        before = env.wram.copy()
        env.reset(7)
        self.assertTrue(np.array_equal(env.wram[:7], before[:7]))
        self.assertTrue(np.array_equal(env.wram[8:], before[8:]))
        self.assertFalse(np.array_equal(env.wram[7], before[7]))

        # Distinct actions are accepted; resetting one lane leaves others alone.
        actions = np.array([(i * 13) & 0xFF for i in range(64)], dtype=np.uint8)
        env.step(actions, frames_per_step=1, render_last=False)
        before2 = env.wram.copy()
        env.reset(3)
        self.assertTrue(np.array_equal(env.wram[2], before2[2]))
        self.assertFalse(np.array_equal(env.wram[3], before2[3]))

    def test_kits_way_home_64_parallel(self) -> None:
        self._run_rom("kits-way-home.gbc")

    def test_signal_lost_64_parallel(self) -> None:
        self._run_rom("signal-lost.gb")


@unittest.skipIf(IS_MOCK, "mock library does not execute ROMs")
class TestKitHooks(unittest.TestCase):
    def test_kit_ram_hooks_and_script(self) -> None:
        rom = ROM_PATHS["kits-way-home.gbc"]
        env = env_cls()(rom, n_envs=1, frames_per_step=1, render_last=False)

        before = _kit_hooks(env)
        self.assertEqual(before["kx"], 0)
        self.assertEqual(before["ky"], 0)

        taps = _kit_enter_woods(env, 0)
        self.assertGreaterEqual(taps, 5)
        self.assertLessEqual(taps, 8)

        hooks = _kit_hooks(env)
        self.assertEqual(hooks["kx"], 32)
        self.assertEqual(hooks["ky"], 64)
        self.assertEqual(hooks["hearts"], 3)
        self.assertEqual(hooks["room_i"], 0)
        self.assertEqual(hooks["cur_act"], 0)
        self.assertEqual(hooks["wood"], 0)
        self.assertEqual(hooks["den_hp"], 0)
        self.assertEqual(hooks["won"], 0)
        self.assertEqual(hooks["lost"], 0)

        # CPU-mapped ABI reads agree with the physical WRAM view.
        kx_bytes = env.observe_ram(0, KIT_KX, 4)
        self.assertEqual(kx_bytes.tobytes(), env.read_wram(0, KIT_KX, 4).tobytes())
        self.assertEqual(_le16(kx_bytes, 0), 32)
        self.assertEqual(_le16(kx_bytes, 2), 64)
        self.assertEqual(int(env.observe_ram(0, KIT_HEARTS, 1)[0]), 3)
        self.assertEqual(int(env.read_wram(0, KIT_HEARTS, 1)[0]), 3)
        self.assertEqual(int(env.observe_ram(0, KIT_ROOM_I, 1)[0]), 0)
        self.assertEqual(int(env.observe_ram(0, KIT_CUR_ACT, 1)[0]), 0)
        self.assertEqual(int(env.read_wram(0, KIT_ROOM_I, 1)[0]), 0)
        self.assertEqual(int(env.read_wram(0, KIT_CUR_ACT, 1)[0]), 0)
        # HRAM is readable through the same CPU-addressed ABI.
        hram = env.read_wram(0, 0xFF80, 4)
        self.assertEqual(hram.shape, (4,))
        self.assertEqual(hram.tobytes(), env.observe_ram(0, 0xFF80, 4).tobytes())

        # GBDK VBlank counter ticks while frames advance.
        t0 = _kit_hooks(env)["sys_time"]
        env.step(np.zeros(1, dtype=np.uint8), frames_per_step=10, render_last=True)
        t1 = _kit_hooks(env)["sys_time"]
        self.assertGreater((t1 - t0) & 0xFFFF, 0)
        self.assertLessEqual((t1 - t0) & 0xFFFF, 20)

        # The rendered room frame is non-black.
        obs = env.obs
        self.assertTrue(bool(np.any(obs[0, :, :, :3] != 0)))
        self.assertTrue(bool(np.all(obs[0, :, :, 3] == 255)))

        # Booting with zero hearts must not terminate the episode.
        env_reward = env_cls()(
            rom, n_envs=1, reward_mode=tg.REWARD_KIT, render_last=False
        )
        env_reward.reset()
        env_reward.step(np.zeros(1, dtype=np.uint8), frames_per_step=1)
        self.assertEqual(env_reward.rewards.shape, (1,))
        self.assertTrue(bool(np.isfinite(env_reward.rewards[0])))
        self.assertEqual(int(env_reward.dones[0]), 0)


@unittest.skipIf(IS_MOCK, "mock library does not execute ROMs")
class TestExactReplay(unittest.TestCase):
    def _schedule(self, t: int, lane: int) -> int:
        # Full-spread deterministic byte schedule; includes START/A implicitly.
        return (t * 29 + lane * 31 + 7) & 0xFF

    def _step_action(self, env: tg.VectorGameBoyEnv, t: int) -> None:
        actions = np.array(
            [self._schedule(t, lane) for lane in range(env.n_envs)], dtype=np.uint8
        )
        env.step(actions, frames_per_step=1, render_last=True)

    def _check_rom(self, rom_name: str) -> None:
        rom = ROM_PATHS[rom_name]
        steps = 90
        a = env_cls()(rom, n_envs=4, render_last=True)
        b = env_cls()(rom, n_envs=4, render_last=True)
        a.reset()
        b.reset()
        for t in range(steps):
            self._step_action(a, t)
            self._step_action(b, t)
            self.assertTrue(np.array_equal(a.wram, b.wram), f"wram diverged at {t}")
            self.assertTrue(np.array_equal(a.obs, b.obs), f"obs diverged at {t}")

        # Snapshot/replay: save every lane, diverge, restore, replay.
        saved_wram = a.wram.copy()
        for lane in range(4):
            a.snapshot(lane, lane)
        for _ in range(20):
            a.step(
                np.array([0x80, 0x10, 0x01, 0x00], dtype=np.uint8),
                frames_per_step=1,
                render_last=True,
            )
        self.assertFalse(np.array_equal(a.wram, saved_wram))
        for lane in range(4):
            a.restore(lane, lane)
        self.assertTrue(np.array_equal(a.wram, saved_wram))
        # The restored batch replays the same action schedule identically.
        for t in range(steps):
            self._step_action(a, t)
            self._step_action(b, t)
            self.assertTrue(np.array_equal(a.wram, b.wram), f"replay wram at {t}")
            self.assertTrue(np.array_equal(a.obs, b.obs), f"replay obs at {t}")

        # A single-lane snapshot only restores that lane, not its neighbours.
        a.save_snapshot(2, 0)
        a.step(
            np.array([0x80, 0x10, 0x01, 0x00], dtype=np.uint8),
            frames_per_step=1,
            render_last=False,
        )
        before_load = a.wram.copy()
        a.load_snapshot(2, 0)
        self.assertTrue(np.array_equal(a.wram[2], before_load[2]) is False)
        self.assertTrue(np.array_equal(a.wram[0], before_load[0]))
        self.assertTrue(np.array_equal(a.wram[1], before_load[1]))
        self.assertTrue(np.array_equal(a.wram[3], before_load[3]))

    def test_replay_kits_way_home(self) -> None:
        self._check_rom("kits-way-home.gbc")

    def test_replay_signal_lost(self) -> None:
        self._check_rom("signal-lost.gb")

    def test_frames_per_step_matches_single_frames(self) -> None:
        for rom_name in ROM_NAMES:
            rom = ROM_PATHS[rom_name]
            fast = env_cls()(rom, n_envs=1, render_last=True)
            slow = env_cls()(rom, n_envs=1, render_last=True)
            fast.reset()
            slow.reset()
            action = np.array([tg.BTN_A], dtype=np.uint8)
            for _chunk in range(6):
                fast.step(action, frames_per_step=4, render_last=True)
                for i in range(4):
                    slow.step(
                        action,
                        frames_per_step=1,
                        render_last=(i == 3),
                    )
                self.assertTrue(
                    np.array_equal(fast.wram, slow.wram),
                    f"{rom_name}: WRAM differs for frames_per_step=4",
                )
                self.assertTrue(
                    np.array_equal(fast.obs, slow.obs),
                    f"{rom_name}: framebuffer differs for frames_per_step=4",
                )


class TestErrorPaths(unittest.TestCase):
    def setUp(self) -> None:
        self.rom = ROM_PATHS["kits-way-home.gbc"]

    def test_output_alias_and_restore(self) -> None:
        env = env_cls()(self.rom, n_envs=4, reward_mode=tg.REWARD_NOVELTY)
        env.step(env.dones)  # input would alias a mutable ABI output
        env.snapshot(1)
        frame = env.obs[1].copy()
        reward = env.rewards[1]
        env.reset(1)
        self.assertEqual(env.rewards[1], 0)
        env.restore(1)
        self.assertTrue(np.array_equal(env.obs[1], frame))
        self.assertEqual(env.rewards[1], reward)

    def test_bad_constructor_args(self) -> None:
        with self.assertRaises(ValueError):
            env_cls()(self.rom, n_envs=0)
        with self.assertRaises(ValueError):
            env_cls()(self.rom, n_envs=1, frames_per_step=0)
        with self.assertRaises(ValueError):
            env_cls()(self.rom, n_envs=1, frames_per_step=0x1_0000_0000)
        with self.assertRaises(ValueError):
            env_cls()(self.rom, n_envs=1, model_override=4)
        with self.assertRaises(ValueError):
            env_cls()(self.rom, n_envs=1, reward_mode=256)
        with self.assertRaises(ValueError):
            env_cls()(self.rom, n_envs=1, n_slots=0)
        with self.assertRaises(FileNotFoundError):
            env_cls()("/nonexistent/rom.gbc", n_envs=1)
        with self.assertRaises(ValueError):
            env_cls()(b"", n_envs=1)
        with self.assertRaises(FileNotFoundError):
            env_cls()(self.rom, n_envs=1, lib_path="/nonexistent/libgb_gym.so")

    def test_bad_step_and_snapshot_indices(self) -> None:
        env = env_cls()(self.rom, n_envs=4, n_slots=2)
        with self.assertRaises(ValueError):
            env.step(np.zeros(4, dtype=np.uint8), frames_per_step=0)
        with self.assertRaises(ValueError):
            env.step(
                np.zeros(4, dtype=np.uint8), frames_per_step=0x1_0000_0000
            )
        with self.assertRaises(ValueError):
            env.step(np.zeros(4, dtype=np.uint8), reward_mode=256)
        with self.assertRaises(ValueError):
            env.step(np.zeros((4, 2), dtype=np.uint8))
        with self.assertRaises(ValueError):
            env.step(256)
        with self.assertRaises(IndexError):
            env.reset(4)
        with self.assertRaises(IndexError):
            env.save_snapshot(4, 0)
        with self.assertRaises(IndexError):
            env.load_snapshot(0, 2)
        with self.assertRaises(IndexError):
            env.wram_view(4)
        with self.assertRaises(ValueError):
            env.read_wram(0, 0xC000, 0)
        with self.assertRaises(ValueError):
            env.read_wram(0, 0xC000, -1)
        with self.assertRaises(ValueError):
            env.observe_ram(0, 0xC000, -1)
        with self.assertRaises(tg.GymError) as cm:
            env.read_wram(4, 0xC000, 1)
        self.assertLess(cm.exception.code, 0)
        with self.assertRaises(tg.GymError):
            env.read_wram(0, 0xBFFF, 1)
        # Loading a slot that was never saved is rejected before the C call.
        self.assertFalse(any(env.slot_valid))
        with self.assertRaises(ValueError):
            env.load_snapshot(0, 0)
        with self.assertRaises(ValueError):
            env.restore(1, 1)
        env.snapshot(1, 1)
        self.assertEqual(env.slot_valid, (False, True))
        env.restore(1, 1)
        # Valid CPU-addressed reads (bank 0 at 0xC000) match the physical view.
        self.assertEqual(env.read_wram(0, 0xC000, 1).shape, (1,))
        if not IS_MOCK:
            row = env.wram[0].copy()
            self.assertEqual(
                env.read_wram(0, 0xC000, 0x1000).tobytes(),
                row[:0x1000].tobytes(),
            )
            self.assertEqual(
                env.read_wram(0, 0xC010, 4).tobytes(), row[0x10:0x14].tobytes()
            )
            self.assertEqual(env.read_wram(0, 0xD000, 4).shape, (4,))
            self.assertEqual(env.observe_ram(0, 0xFF80, 4).shape, (4,))

    def test_observe_ram_and_native_negative_errors(self) -> None:
        env = env_cls()(self.rom, n_envs=2)
        env.step(np.zeros(2, dtype=np.uint8), frames_per_step=1)
        # Valid CPU-mapped read (bank 0 at 0xC000) matches physical WRAM.
        if IS_MOCK:
            got = env.observe_ram(0, 0xC000, 1)
            self.assertEqual(got.dtype, np.uint8)
            self.assertEqual(got.tobytes(), env.read_wram(0, 0xC000, 1).tobytes())
        else:
            got = env.observe_ram(0, 0xC000, 4)
            self.assertEqual(got.dtype, np.uint8)
            self.assertEqual(got.tobytes(), env.read_wram(0, 0xC000, 4).tobytes())
        # Invalid env index -> native negative status -> GymError.
        with self.assertRaises(tg.GymError) as cm:
            env.observe_ram(9, 0xC000, 1)
        self.assertLess(cm.exception.code, 0)
        # Region crossings rejected by the C ABI.
        if not IS_MOCK:
            with self.assertRaises(tg.GymError) as cm:
                env.observe_ram(0, 0xFFFE, 2)
            self.assertLess(cm.exception.code, 0)
            with self.assertRaises(tg.GymError) as cm:
                env.observe_ram(0, 0xDFFF, 2)
            self.assertLess(cm.exception.code, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
