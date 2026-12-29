"""Vectorised Game Boy / Game Boy Color environment for RL (ctypes + NumPy).

Wraps the ``gb_gym`` C ABI (``libgb_gym.so``, ABI version 1):

* many independent emulators in one flat native buffer (one batch call per step),
* zero-copy uint8 RGBA observation view, shape ``(N, 144, 160, 4)``,
* zero-copy physical WRAM view, shape ``(N, 32768)`` (32 KiB bank image),
* reset, snapshot save/load, bus-mapped RAM reads, deterministic replay.

The C ABI flattens every Blood slice to ``(ptr, len_elements)`` and returns
``0`` on success, a negative error code otherwise.  Every batch buffer is
allocated once on the Python side and passed by pointer. The native renderer writes into
the caller-owned observation buffer.

Example::

    env = VectorGameBoyEnv("roms/kits-way-home.gbc", n_envs=64)
    obs = env.step(actions=np.zeros(64, dtype=np.uint8), render_last=False)
    hearts = env.read_wram(0, 0xCB60, 1)  # CPU address, bus-mapped
    raw = env.wram  # zero-copy view of all 64 physical WRAM images

The wrapper is not thread-safe: one instance owns one set of native buffers.
"""

from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path
from typing import Any, Iterable

import numpy as np

__all__ = [
    "ABI_VERSION",
    "BTN_A",
    "BTN_B",
    "BTN_DOWN",
    "BTN_LEFT",
    "BTN_RIGHT",
    "BTN_SELECT",
    "BTN_START",
    "BTN_UP",
    "FRAME_BYTES",
    "FRAME_PIXELS",
    "GymAbiError",
    "GymError",
    "MODEL_AUTO",
    "MODEL_CGB",
    "MODEL_CGB_DMG",
    "MODEL_DMG",
    "REWARD_KIT",
    "REWARD_NONE",
    "REWARD_NOVELTY",
    "SCREEN_H",
    "SCREEN_W",
    "VectorGameBoyEnv",
    "WRAM_SIZE",
    "load_library",
]

SCREEN_W = 160
SCREEN_H = 144
FRAME_PIXELS = SCREEN_W * SCREEN_H  # 23040 pixels per frame
FRAME_BYTES = FRAME_PIXELS * 4  # 92160 bytes (RGBA)
WRAM_SIZE = 32768  # physical WRAM bank image (8 * 4 KiB)
ABI_VERSION = 1

#: ``model_override`` values accepted by the C ABI.
MODEL_AUTO = 0
MODEL_DMG = 1
MODEL_CGB = 2
MODEL_CGB_DMG = 3

#: ``reward_mode`` values accepted by the C ABI.
REWARD_NONE = 0
REWARD_KIT = 1
REWARD_NOVELTY = 2

#: Button bitmask in the action byte (GBDK ``joypad()`` order).
BTN_RIGHT = 0x01
BTN_LEFT = 0x02
BTN_UP = 0x04
BTN_DOWN = 0x08
BTN_A = 0x10
BTN_B = 0x20
BTN_SELECT = 0x40
BTN_START = 0x80

_LIB_ENV = "TETRACHROMATIC_GYM_LIB"
_TARGET_FPS = 100_000  # documented design target, kept for benchmarks


class GymError(RuntimeError):
    """Raised when the native gym returns a negative status code."""

    def __init__(self, operation: str, code: int, detail: str = "") -> None:
        self.operation = operation
        self.code = int(code)
        message = f"{operation} failed with status {self.code}"
        if detail:
            message = f"{message}: {detail}"
        super().__init__(message)


class GymAbiError(RuntimeError):
    """Raised when the loaded library does not match the expected ABI."""


def _library_candidates(lib_path: str | os.PathLike[str] | None) -> list[Path]:
    here = Path(__file__).resolve()
    if lib_path is not None:
        return [Path(lib_path)]
    env_path = os.environ.get(_LIB_ENV)
    if env_path:
        return [Path(env_path)]
    candidates: list[Path] = []
    # gym/python/tetrachromatic_gym.py -> gym/libgb_gym.so
    candidates.append(here.parent.parent / "libgb_gym.so")
    candidates.append(here.parent / "libgb_gym.so")
    candidates.append(Path.cwd() / "gym" / "libgb_gym.so")
    candidates.append(Path.cwd() / "libgb_gym.so")
    return candidates


def _bind(lib: ctypes.CDLL) -> ctypes.CDLL:
    void_p = ctypes.c_void_p
    size_t = ctypes.c_size_t

    lib.gym_abi_version.restype = ctypes.c_uint32
    lib.gym_abi_version.argtypes = []
    lib.gym_env_size.restype = ctypes.c_uint64
    lib.gym_env_size.argtypes = []
    lib.gym_wram_offset.restype = ctypes.c_uint64
    lib.gym_wram_offset.argtypes = []

    lib.gym_init_batch.restype = ctypes.c_int32
    lib.gym_init_batch.argtypes = [
        void_p, size_t,  # envs
        void_p, size_t,  # rom
        ctypes.c_uint8,  # model_override
    ]
    lib.gym_reset_env.restype = ctypes.c_int32
    lib.gym_reset_env.argtypes = [
        void_p, size_t,  # envs
        ctypes.c_uint64,  # idx
        void_p, size_t,  # rom
        ctypes.c_uint8,  # model_override
    ]
    lib.gym_step_batch.restype = ctypes.c_int32
    lib.gym_step_batch.argtypes = [
        void_p, size_t,  # envs
        void_p, size_t,  # rom
        void_p, size_t,  # actions
        ctypes.c_uint32,  # frames_per_step
        ctypes.c_uint8,  # render_last
        void_p, size_t,  # obs_fb
        void_p, size_t,  # rewards
        void_p, size_t,  # dones
        ctypes.c_uint8,  # reward_mode
    ]
    lib.gym_snapshot_save.restype = ctypes.c_int32
    lib.gym_snapshot_save.argtypes = [
        void_p, size_t,  # envs
        ctypes.c_uint64,  # idx
        void_p, size_t,  # slots
        ctypes.c_uint64,  # slot
    ]
    lib.gym_snapshot_load.restype = ctypes.c_int32
    lib.gym_snapshot_load.argtypes = [
        void_p, size_t,  # envs
        ctypes.c_uint64,  # idx
        void_p, size_t,  # slots
        ctypes.c_uint64,  # slot
    ]
    lib.gym_observe_ram.restype = ctypes.c_int32
    lib.gym_observe_ram.argtypes = [
        void_p, size_t,  # envs
        ctypes.c_uint64,  # idx
        ctypes.c_uint16,  # addr
        void_p, size_t,  # out
    ]
    return lib


def load_library(lib_path: str | os.PathLike[str] | None = None) -> ctypes.CDLL:
    """Load and bind ``libgb_gym.so``.

    Resolution order: explicit ``lib_path``, ``$TETRACHROMATIC_GYM_LIB``,
    ``gym/libgb_gym.so`` next to this package, ``gym/libgb_gym.so`` relative to
    the working directory, then ``./libgb_gym.so``.
    """
    tried: list[str] = []
    for candidate in _library_candidates(lib_path):
        tried.append(str(candidate))
        if candidate.is_file():
            lib = ctypes.CDLL(str(candidate))
            try:
                return _bind(lib)
            except AttributeError as exc:
                raise GymAbiError(
                    f"{candidate} is missing a gb_gym export: {exc}"
                ) from exc
    raise FileNotFoundError(
        f"could not find libgb_gym.so (tried: {', '.join(tried)}); "
        f"set ${_LIB_ENV} or pass lib_path"
    )


class VectorGameBoyEnv:
    """A batch of ``n_envs`` independent Game Boy emulators.

    Parameters
    ----------
    rom:
        Path to a ROM (``str`` / ``os.PathLike``) or the raw ROM bytes.
    n_envs:
        Number of parallel environments (>= 1).
    model_override:
        ``0`` auto-detect, ``1`` DMG, ``2`` CGB, ``3`` CGB in DMG mode.
    frames_per_step:
        Default number of emulated frames per :meth:`step`.
    render_last:
        Default for whether the last frame of a step is rendered into the
        framebuffer observation.  ``False`` is the headless fast path; the
        observation then holds the previous rendered frame.
    reward_mode:
        ``0`` no reward, ``1`` Kit's Way Home hooks, ``2`` WRAM change reward.
    n_slots:
        Number of snapshot slots (>= 1).
    lib_path:
        Optional explicit path to ``libgb_gym.so``.
    lib:
        Optional preloaded library (already bound with :func:`load_library`).
    """

    # Re-exported for convenience: VectorGameBoyEnv.SCREEN_W, etc.
    SCREEN_W = SCREEN_W
    SCREEN_H = SCREEN_H
    FRAME_PIXELS = FRAME_PIXELS
    FRAME_BYTES = FRAME_BYTES
    WRAM_SIZE = WRAM_SIZE

    def __init__(
        self,
        rom: str | os.PathLike[str] | bytes | bytearray | memoryview,
        n_envs: int = 1,
        *,
        model_override: int = MODEL_AUTO,
        frames_per_step: int = 1,
        render_last: bool = True,
        reward_mode: int = REWARD_NONE,
        n_slots: int = 4,
        lib_path: str | os.PathLike[str] | None = None,
        lib: ctypes.CDLL | None = None,
    ) -> None:
        if n_envs < 1:
            raise ValueError(f"n_envs must be >= 1, got {n_envs}")
        if not 0 <= int(model_override) <= 3:
            raise ValueError(f"model_override must be in 0..3, got {model_override}")
        if frames_per_step < 1 or frames_per_step > 0xFFFFFFFF:
            raise ValueError(
                f"frames_per_step must be in 1..0xffffffff, got {frames_per_step}"
            )
        if reward_mode < 0 or reward_mode > 255:
            raise ValueError(f"reward_mode must be in 0..255, got {reward_mode}")
        if n_slots < 1:
            raise ValueError(f"n_slots must be >= 1, got {n_slots}")
        if sys.byteorder != "little":
            raise RuntimeError("RGBA uint8 view requires a little-endian host")

        self._n = int(n_envs)
        self._frames_per_step = int(frames_per_step)
        self._render_last = bool(render_last)
        self._reward_mode = int(reward_mode)
        self._n_slots = int(n_slots)
        self._model_override = int(model_override)

        self._lib = _bind(lib) if lib is not None else load_library(lib_path)
        abi = int(self._lib.gym_abi_version())
        if abi != ABI_VERSION:
            raise GymAbiError(
                f"libgb_gym.so ABI version {abi} != expected {ABI_VERSION}"
            )

        self._env_size = int(self._lib.gym_env_size())
        self._wram_offset = int(self._lib.gym_wram_offset())
        if self._env_size <= 0:
            raise GymAbiError(f"gym_env_size() returned {self._env_size}")
        if self._wram_offset + WRAM_SIZE > self._env_size:
            raise GymAbiError(
                f"WRAM extent [{self._wram_offset}, {self._wram_offset + WRAM_SIZE}) "
                f"does not fit in GymEnv size {self._env_size}"
            )

        # ROM bytes: kept alive for the lifetime of the batch (C borrows the ptr).
        if isinstance(rom, (bytes, bytearray, memoryview)):
            self.rom_path: Path | None = None
            rom_bytes = bytes(rom)
        else:
            self.rom_path = Path(rom)
            rom_bytes = self.rom_path.read_bytes()
        if not rom_bytes:
            raise ValueError("ROM is empty")
        self._rom_bytes = rom_bytes
        self._rom = np.frombuffer(self._rom_bytes, dtype=np.uint8)
        self._rom_len = int(self._rom.size)
        self._addr_rom = int(self._rom.ctypes.data)

        # Separate mutable buffers satisfy the native exclusivity contract.
        self._envs = np.zeros((self._n, self._env_size), dtype=np.uint8)
        self._slots = np.zeros((self._n_slots, self._env_size), dtype=np.uint8)
        self._actions = np.zeros(self._n, dtype=np.uint8)
        self._rewards = np.zeros(self._n, dtype=np.float32)
        self._dones = np.zeros(self._n, dtype=np.uint8)
        self._obs_u32 = np.zeros((self._n, FRAME_PIXELS), dtype=np.uint32)
        self._obs = self._obs_u32.view(np.uint8).reshape(
            self._n, SCREEN_H, SCREEN_W, 4
        )
        self._wram = self._envs[
            :, self._wram_offset : self._wram_offset + WRAM_SIZE
        ]

        self._addr_envs = int(self._envs.ctypes.data)
        self._addr_slots = int(self._slots.ctypes.data)
        self._addr_actions = int(self._actions.ctypes.data)
        self._addr_rewards = int(self._rewards.ctypes.data)
        self._addr_dones = int(self._dones.ctypes.data)
        self._addr_obs = int(self._obs_u32.ctypes.data)

        self._slot_valid = [False] * self._n_slots
        self._saved_obs = np.empty((self._n_slots, FRAME_PIXELS), dtype=np.uint32)
        self._saved_rewards = np.empty(self._n_slots, dtype=np.float32)
        self._saved_dones = np.empty(self._n_slots, dtype=np.uint8)
        self._initialized = False
        self._call_init_batch()
        self._initialized = True

    # ------------------------------------------------------------------ info
    @property
    def n_envs(self) -> int:
        return self._n

    @property
    def env_size(self) -> int:
        return self._env_size

    @property
    def wram_offset(self) -> int:
        return self._wram_offset

    @property
    def n_slots(self) -> int:
        return self._n_slots

    @property
    def slot_valid(self) -> tuple[bool, ...]:
        """Whether each snapshot slot has been saved at least once."""
        return tuple(self._slot_valid)

    @property
    def rom_bytes(self) -> bytes:
        return self._rom_bytes

    @property
    def default_frames_per_step(self) -> int:
        return self._frames_per_step

    @property
    def default_render_last(self) -> bool:
        return self._render_last

    @property
    def default_reward_mode(self) -> int:
        return self._reward_mode

    @property
    def lib(self) -> ctypes.CDLL:
        """The bound native library (for advanced/raw calls)."""
        return self._lib

    # ----------------------------------------------------------- zero-copy views
    @property
    def wram(self) -> np.ndarray:
        """Zero-copy view of physical WRAM, ``uint8`` shape ``(N, 32768)``."""
        return self._wram

    def wram_view(self, idx: int = 0) -> np.ndarray:
        """Zero-copy view of one env's physical WRAM, ``uint8`` shape ``(32768,)``."""
        return self._wram[self._check_env(idx)]

    @property
    def obs(self) -> np.ndarray:
        """Zero-copy RGBA observation view, ``uint8`` shape ``(N, 144, 160, 4)``."""
        return self._obs

    @property
    def rewards(self) -> np.ndarray:
        """Zero-copy ``float32`` rewards from the last step, shape ``(N,)``."""
        return self._rewards

    @property
    def dones(self) -> np.ndarray:
        """Zero-copy ``uint8`` done flags from the last step, shape ``(N,)``."""
        return self._dones

    @property
    def actions(self) -> np.ndarray:
        """Zero-copy ``uint8`` action buffer, shape ``(N,)``."""
        return self._actions

    # -------------------------------------------------------------- validation
    def _check_env(self, idx: int) -> int:
        i = int(idx)
        if i < 0 or i >= self._n:
            raise IndexError(f"env index {i} out of range for n_envs={self._n}")
        return i

    def _check_slot(self, slot: int) -> int:
        s = int(slot)
        if s < 0 or s >= self._n_slots:
            raise IndexError(f"slot {s} out of range for n_slots={self._n_slots}")
        return s

    def _raise(self, operation: str, code: int) -> None:
        raise GymError(operation, code)

    def _trap(self) -> str | None:
        """Return Blood's per-thread trap message if the last call trapped."""
        fn = getattr(self._lib, "blood_cdylib_last_trap", None)
        if fn is None:
            return None
        try:
            fn.restype = ctypes.c_int32
            fn.argtypes = []
            if fn() == 0:
                return None
            msg_fn = getattr(self._lib, "blood_last_trap_msg", None)
            if msg_fn is not None:
                msg_fn.restype = ctypes.c_char_p
                msg_fn.argtypes = []
                raw = msg_fn()
                if raw:
                    return raw.decode("utf-8", "replace")
            return "native trap"
        except Exception:  # pragma: no cover - diagnostics only
            return None

    # ------------------------------------------------------------------ native
    def _call_init_batch(self) -> None:
        rc = self._lib.gym_init_batch(
            self._addr_envs,
            self._n,
            self._addr_rom,
            self._rom_len,
            self._model_override,
        )
        if rc != 0:
            self._raise("gym_init_batch", rc)
        trap = self._trap()
        if trap is not None:
            raise GymAbiError(f"gym_init_batch trapped: {trap}")

    # ------------------------------------------------------------------ resets
    def reset(self, idx: int | None = None) -> None:
        """Reset one env, or every env when ``idx`` is ``None``."""
        if idx is None:
            self._call_init_batch()
            i = slice(None)
        else:
            i = self._check_env(idx)
            rc = self._lib.gym_reset_env(
                self._addr_envs, self._n, i, self._addr_rom, self._rom_len,
                self._model_override,
            )
            if rc != 0:
                self._raise("gym_reset_env", rc)
        self._obs_u32[i] = 0
        self._dones[i] = 0
        self._rewards[i] = 0

    def reset_env(self, idx: int) -> None:
        self.reset(idx)

    def reset_done(self) -> int:
        """Reset every env whose done flag is set; returns count reset."""
        count = 0
        for i in range(self._n):
            if self._dones[i]:
                self.reset(i)
                count += 1
        return count

    # ------------------------------------------------------------------- steps
    def step(
        self,
        actions: int | np.integer | Iterable[int] | np.ndarray | None = None,
        *,
        frames_per_step: int | None = None,
        render_last: bool | int | None = None,
        reward_mode: int | None = None,
    ) -> np.ndarray:
        """Advance every env by ``frames_per_step`` frames.

        ``actions`` may be ``None`` (all zero), a scalar byte broadcast to all
        envs, or a contiguous ``uint8`` array of shape ``(N,)`` (passed with
        zero copy).  Returns the zero-copy RGBA observation view
        ``(N, 144, 160, 4)``; ``self.rewards`` and ``self.dones`` hold the
        outputs of this step.
        """
        n = self._n
        f = self._frames_per_step if frames_per_step is None else int(frames_per_step)
        r = self._render_last if render_last is None else bool(render_last)
        m = self._reward_mode if reward_mode is None else int(reward_mode)
        if f < 1 or f > 0xFFFFFFFF:
            raise ValueError(
                f"frames_per_step must be in 1..0xffffffff, got {f}"
            )
        if m < 0 or m > 255:
            raise ValueError(f"reward_mode must be in 0..255, got {m}")

        keepalive: np.ndarray | None = None
        if actions is None:
            self._actions.fill(0)
            p_actions = self._addr_actions
        elif isinstance(actions, (int, np.integer)):
            v = int(actions)
            if v < 0 or v > 255:
                raise ValueError(f"action byte out of range: {v}")
            self._actions.fill(v)
            p_actions = self._addr_actions
        else:
            arr = np.asarray(actions)
            if (
                arr.dtype == np.uint8
                and arr.shape == (n,)
                and arr.flags.c_contiguous
                and not any(np.may_share_memory(arr, dst) for dst in (
                    self._envs, self._obs, self._rewards, self._dones
                ))
            ):
                keepalive = arr
                p_actions = int(arr.ctypes.data)
            else:
                if arr.dtype.kind not in "iu":
                    raise TypeError(
                        f"actions must be integers or uint8, got dtype {arr.dtype}"
                    )
                if arr.ndim == 0:
                    v = int(arr)
                    if v < 0 or v > 255:
                        raise ValueError(f"action byte out of range: {v}")
                    self._actions.fill(v)
                elif arr.shape == (n,):
                    if arr.size and (int(arr.min()) < 0 or int(arr.max()) > 255):
                        raise ValueError("actions must be in 0..255")
                    self._actions[:] = arr
                else:
                    raise ValueError(
                        f"actions must be a scalar or shape ({n},), got {arr.shape}"
                    )
                p_actions = self._addr_actions

        rc = self._lib.gym_step_batch(
            self._addr_envs,
            n,
            self._addr_rom,
            self._rom_len,
            p_actions,
            n,
            f,
            1 if r else 0,
            self._addr_obs,
            n * FRAME_PIXELS,
            self._addr_rewards,
            n,
            self._addr_dones,
            n,
            m,
        )
        del keepalive  # only needed to keep a caller-provided array alive
        if rc != 0:
            self._raise("gym_step_batch", rc)
        trap = self._trap()
        if trap is not None:
            raise GymAbiError(f"gym_step_batch trapped: {trap}")
        return self._obs

    # --------------------------------------------------------------- snapshots
    def snapshot(self, idx: int = 0, slot: int = 0) -> None:
        """Save env ``idx``'s full native state into snapshot ``slot``."""
        i = self._check_env(idx)
        s = self._check_slot(slot)
        rc = self._lib.gym_snapshot_save(
            self._addr_envs, self._n, i, self._addr_slots, self._n_slots, s
        )
        if rc != 0:
            self._raise("gym_snapshot_save", rc)
        self._saved_obs[s] = self._obs_u32[i]
        self._saved_rewards[s] = self._rewards[i]
        self._saved_dones[s] = self._dones[i]
        self._slot_valid[s] = True

    def restore(self, idx: int = 0, slot: int = 0) -> None:
        """Restore env ``idx``'s full native state from snapshot ``slot``.

        Raises ``ValueError`` if ``slot`` has never been saved on this instance.
        Observation, reward and done views reflect the restored step immediately.
        """
        i = self._check_env(idx)
        s = self._check_slot(slot)
        if not self._slot_valid[s]:
            raise ValueError(f"snapshot slot {s} has not been saved")
        rc = self._lib.gym_snapshot_load(
            self._addr_envs, self._n, i, self._addr_slots, self._n_slots, s
        )
        if rc != 0:
            self._raise("gym_snapshot_load", rc)

        self._obs_u32[i] = self._saved_obs[s]
        self._rewards[i] = self._saved_rewards[s]
        self._dones[i] = self._saved_dones[s]

    # Common aliases.
    save_snapshot = snapshot
    load_snapshot = restore
    snapshot_save = snapshot
    snapshot_load = restore
    restore_snapshot = restore

    # --------------------------------------------------------------- RAM reads
    def observe_ram(self, idx: int = 0, addr: int = 0, length: int = 1) -> np.ndarray:
        """Read ``length`` bytes from CPU address space ``addr`` via the C ABI.

        Uses the emulator's bus mapping (switched CGB WRAM bank, HRAM, ...).
        Returns a fresh ``uint8`` array; raises :class:`GymError` on a negative
        status (bad address range or env index).
        """
        a = int(addr)
        if a < 0 or a > 0xFFFF:
            raise ValueError(f"address {a} is not a 16-bit CPU address")
        n = int(length)
        if not 0 <= n <= 0x10000:
            raise ValueError(f"length outside CPU address space: {n}")
        out = np.empty(n, dtype=np.uint8)
        rc = self._lib.gym_observe_ram(
            self._addr_envs,
            self._n,
            int(idx),
            a,
            int(out.ctypes.data),
            n,
        )
        if rc != 0:
            self._raise("gym_observe_ram", rc)
        return out

    def read_wram(self, env_idx: int = 0, addr: int = 0xC000, length: int = 1) -> np.ndarray:
        """Read ``length`` bytes at 16-bit CPU address ``addr`` for ``env_idx``.

        CPU address mapping follows the emulator bus (``gym_observe_ram``):
        ``0xC000``-``0xCFFF`` is WRAM bank 0, ``0xD000``-``0xDFFF`` is the
        currently selected CGB WRAM bank (bank 1 on DMG), and ``0xFF80``-
        ``0xFFFE`` is HRAM.  Returns a fresh ``uint8`` array of shape
        ``(length,)``; negative lengths or invalid ranges raise.

        For the raw physical 32 KiB WRAM bank image use :attr:`wram` or
        :meth:`wram_view` (zero-copy).
        """
        n = int(length)
        if n <= 0:
            raise ValueError(f"length must be >= 1, got {n}")
        return self.observe_ram(env_idx, addr, n)

    # -------------------------------------------------------------- context mgr
    def __enter__(self) -> VectorGameBoyEnv:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        # Buffers are owned by this instance; dropping it releases them.
        return None

    def __repr__(self) -> str:
        rom = str(self.rom_path) if getattr(self, "rom_path", None) else "<bytes>"
        return (
            f"VectorGameBoyEnv(rom={rom!r}, n_envs={self._n}, "
            f"env_size={self._env_size}, wram_offset={self._wram_offset}, "
            f"frames_per_step={self._frames_per_step}, "
            f"render_last={self._render_last}, reward_mode={self._reward_mode})"
        )
