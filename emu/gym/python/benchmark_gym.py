#!/usr/bin/env python3
"""End-to-end Python FPS benchmark for the vectorised Game Boy gym.

Runs ``tetrachromatic_gym.VectorGameBoyEnv`` over both bundled ROMs, batch
sizes 16/64/128/256 and three modes matching the native benchmark:

  headless  frames_per_step=16, render_last=0   (no pixel compositing)
  skip4     frames_per_step=4, render_last=1    (4 frames per env step, last rendered)
  full      frames_per_step=1, render_last=1    (composite every frame)

Every trial calls the Python wrapper's ``step()`` in a tight loop, so the
numbers include ctypes/NumPy overhead (end-to-end Python throughput).  A
"frame" is one emulated Game Boy frame: ``env_steps * frames_per_step``, and
the headless target counts frames the same way.

    python3 gym/python/benchmark_gym.py
    python3 gym/python/benchmark_gym.py --ns 16,64,128,256 --trials 3 --json
    python3 gym/python/benchmark_gym.py --require-target
    python3 gym/python/benchmark_gym.py --cold --steps 16   # cold-start baseline

Warmup policy: before the timed trials, each configuration runs at least
``--min-warmup-frames`` (default 64) emulated frames per env in warmup
trials, using ``max(--warmups, ceil(min_warmup_frames / (steps *
frames_per_step)))`` trials.  ``--cold`` disables warmups entirely (zero
warmup trials and frames) to capture a cold-start baseline. Each trial
resets the emulator, then advances 64 untimed headless frames per lane
before starting the timer. With ``--cold`` timing starts at reset instead.

100,000+ frames/s headless is the design target.
"""

from __future__ import annotations

import argparse
import gc
import json
import os
import statistics
import sys
import time
from pathlib import Path

# Keep BLAS/OpenMP from spawning threads in a single-threaded benchmark.
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MKL_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np  # noqa: E402

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import tetrachromatic_gym as tg  # noqa: E402

ROM_NAMES = ("kits-way-home.gbc", "signal-lost.gb")
TARGET_FPS = 100_000

MODES = {
    "headless": {"frames_per_step": 16, "render_last": 0},
    "skip4": {"frames_per_step": 4, "render_last": 1},
    "full": {"frames_per_step": 1, "render_last": 1},
}

#: Older mode names accepted for backwards compatibility.
MODE_ALIASES = {"render": "full"}

MIN_STEPS = 4
MAX_STEPS = 4096
DEFAULT_WARMUPS = 1
DEFAULT_MIN_WARMUP_FRAMES = 64
DEFAULT_SETTLE_FRAMES = 64


def find_rom_dir() -> Path | None:
    candidates: list[Path] = []
    env_dir = os.environ.get("TETRACHROMATIC_ROMS")
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.append(HERE.parents[2] / "roms")
    candidates.append(Path.cwd() / "roms")
    candidates.append(Path.cwd().parent / "roms")
    for cand in candidates:
        if all((cand / name).is_file() for name in ROM_NAMES):
            return cand
    return None


def cpu_model() -> str:
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return "unknown"


def action_table(n: int) -> np.ndarray:
    """Deterministic 256-row action schedule, shape (256, N) uint8."""
    t = np.arange(256, dtype=np.uint16)[:, None]
    lane = np.arange(n, dtype=np.uint16)[None, :]
    return ((t * 17 + lane * 31 + 3) & 0xFF).astype(np.uint8)


def run_trial(
    env: tg.VectorGameBoyEnv,
    table: np.ndarray,
    steps: int,
    frames_per_step: int,
    render_last: bool,
    settle_frames: int = 0,
) -> float:
    """Time ``steps`` wrapper calls; returns wall milliseconds.

    After reset and GC setup, when ``settle_frames > 0`` one untimed settle
    step runs ``settle_frames`` frames per env so the timer never starts
    immediately after a reset.
    """
    env.reset()
    gc.collect()
    gc.disable()
    try:
        if settle_frames > 0:
            env.step(
                table[0],
                frames_per_step=settle_frames,
                render_last=False,
                reward_mode=0,
            )
        t0 = time.perf_counter_ns()
        for t in range(steps):
            env.step(
                table[t & 255],
                frames_per_step=frames_per_step,
                render_last=render_last,
                reward_mode=0,
            )
        t1 = time.perf_counter_ns()
    finally:
        gc.enable()
    return (t1 - t0) / 1e6


def choose_steps(
    env: tg.VectorGameBoyEnv,
    table: np.ndarray,
    fps: int,
    render_last: bool,
    target_seconds: float,
) -> int:
    """Pick a step count so one timed trial lasts about ``target_seconds``."""
    env.reset()
    t0 = time.perf_counter_ns()
    for _ in range(4):
        env.step(
            table[0],
            frames_per_step=fps,
            render_last=render_last,
            reward_mode=0,
        )
    elapsed = (time.perf_counter_ns() - t0) / 1e9
    per_step = max(elapsed / 4.0, 1e-9)
    steps = int(round(target_seconds / per_step))
    return max(MIN_STEPS, min(MAX_STEPS, steps))


def bench_config(
    env: tg.VectorGameBoyEnv,
    rom: str,
    n: int,
    mode: str,
    table: np.ndarray,
    steps: int | None,
    trials: int,
    warmups: int,
    target_seconds: float,
    min_warmup_frames: int = DEFAULT_MIN_WARMUP_FRAMES,
    cold: bool = False,
) -> dict:
    cfg = MODES[mode]
    fps = cfg["frames_per_step"]
    render_last = bool(cfg["render_last"])
    if steps is None:
        steps = choose_steps(env, table, fps, render_last, target_seconds)

    per_trial_frames = steps * fps
    settle_frames = 0 if cold else DEFAULT_SETTLE_FRAMES
    if cold:
        warmups_effective = 0
    else:
        min_trials = (
            (min_warmup_frames + per_trial_frames - 1) // per_trial_frames
            if min_warmup_frames > 0
            else 0
        )
        warmups_effective = max(warmups, min_trials)
    warmup_frames_per_env = warmups_effective * per_trial_frames

    for _ in range(warmups_effective):
        run_trial(env, table, steps, fps, render_last, settle_frames)

    trial_ms = [
        run_trial(env, table, steps, fps, render_last, settle_frames)
        for _ in range(trials)
    ]
    median_ms = statistics.median(trial_ms)
    seconds = median_ms / 1000.0
    env_steps = n * steps
    frames = env_steps * fps
    return {
        "rom": rom,
        "n": n,
        "mode": mode,
        "frames_per_step": fps,
        "render_last": cfg["render_last"],
        "steps": steps,
        "env_steps": env_steps,
        "frames": frames,
        "trials_ms": [round(x, 3) for x in trial_ms],
        "median_ms": round(median_ms, 3),
        "env_steps_per_s": round(env_steps / seconds, 1),
        "observations_per_s": round(env_steps / seconds, 1),
        "frames_per_s": round(frames / seconds, 1),
        "warmups_effective": warmups_effective,
        "warmup_frames_per_env": warmup_frames_per_env,
        "settle_frames": settle_frames,
        "settle_frames_per_env": settle_frames,
        "cold": cold,
        "done_seen": bool(np.any(env.dones)),
    }


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    ap.add_argument("--rom-dir", help="directory holding both bundled ROMs")
    ap.add_argument("--roms", default=",".join(ROM_NAMES), help="comma list of ROM names")
    ap.add_argument(
        "--ns", default="16,64,128,256", help="comma list of batch sizes"
    )
    ap.add_argument(
        "--modes",
        default="headless,skip4,full",
        help="comma list of modes: headless, skip4, full (alias: render=full)",
    )
    ap.add_argument("--trials", type=int, default=5)
    ap.add_argument(
        "--warmups",
        type=int,
        default=None,
        help=(
            "minimum warmup trials per config before timing "
            f"(default {DEFAULT_WARMUPS}; ignored when --cold)"
        ),
    )
    ap.add_argument(
        "--min-warmup-frames",
        type=int,
        default=DEFAULT_MIN_WARMUP_FRAMES,
        help=(
            "minimum emulated frames per env to run in warmup before timing "
            f"(default {DEFAULT_MIN_WARMUP_FRAMES})"
        ),
    )
    ap.add_argument(
        "--cold",
        action="store_true",
        help="disable all warmups (zero warmup frames) for a cold-start baseline",
    )
    ap.add_argument(
        "--steps",
        type=int,
        help="override batch step calls per trial (default: auto-calibrated)",
    )
    ap.add_argument(
        "--target-seconds",
        type=float,
        default=0.35,
        help="approximate duration of one auto-calibrated trial",
    )
    ap.add_argument("--pin", action="store_true", help="pin process to lowest allowed CPU")
    ap.add_argument("--json", action="store_true", help="print JSON instead of markdown")
    ap.add_argument("--json-out", type=Path, help="also write the JSON payload here")
    ap.add_argument(
        "--require-target",
        action="store_true",
        help="exit 1 unless every headless row reaches 100,000 frames/s",
    )
    return ap


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        ns = [int(x) for x in args.ns.split(",") if x.strip()]
    except ValueError:
        parser.error(f"invalid --ns {args.ns!r}")
    if not ns or any(n < 1 for n in ns):
        parser.error("--ns must be positive integers")

    roms = [r.strip() for r in args.roms.split(",") if r.strip()]
    if not roms:
        parser.error("--roms is empty")
    modes: list[str] = []
    for raw in (m.strip() for m in args.modes.split(",")):
        if not raw:
            continue
        mode = MODE_ALIASES.get(raw, raw)
        if mode not in MODES:
            parser.error(
                f"unknown mode {raw!r}; choose from {sorted(MODES)}"
                + (f" (aliases: {sorted(MODE_ALIASES)})" if MODE_ALIASES else "")
            )
        if mode != raw:
            print(
                f"note: mode {raw!r} is an alias for {mode!r}",
                file=sys.stderr,
            )
        if mode not in modes:
            modes.append(mode)
    if not modes:
        parser.error("--modes is empty")
    if args.trials < 1:
        parser.error("--trials must be >= 1")
    requested_warmups = DEFAULT_WARMUPS if args.warmups is None else args.warmups
    if requested_warmups < 0:
        parser.error("--warmups must be >= 0")
    if args.min_warmup_frames < 0:
        parser.error("--min-warmup-frames must be >= 0")
    if args.cold and args.warmups is not None and args.warmups > 0:
        print(
            f"note: --cold overrides --warmups {args.warmups}; running zero "
            "warmup trials",
            file=sys.stderr,
        )
    if args.steps is not None and args.steps < 1:
        parser.error("--steps must be >= 1")
    if args.target_seconds <= 0:
        parser.error("--target-seconds must be > 0")

    rom_dir = Path(args.rom_dir) if args.rom_dir else find_rom_dir()
    if rom_dir is None or not all((rom_dir / r).is_file() for r in roms):
        parser.error(
            f"ROMs {roms} not found in {rom_dir}; pass --rom-dir or set "
            "TETRACHROMATIC_ROMS"
        )

    pinned = None
    if args.pin and hasattr(os, "sched_setaffinity"):
        allowed = sorted(os.sched_getaffinity(0))
        if allowed:
            pinned = allowed[0]
            os.sched_setaffinity(0, {pinned})

    env_info = {
        "cpu_model": cpu_model(),
        "cpu_count": os.cpu_count(),
        "affinity": sorted(os.sched_getaffinity(0))
        if hasattr(os, "sched_getaffinity")
        else [],
        "pinned_cpu": pinned,
        "python": sys.version.split()[0],
        "numpy": np.__version__,
        "byteorder": sys.byteorder,
        "target_fps": TARGET_FPS,
    }

    tables = {n: action_table(n) for n in ns}
    results: list[dict] = []
    for rom in roms:
        rom_path = rom_dir / rom
        for n in ns:
            env = tg.VectorGameBoyEnv(rom_path, n_envs=n, render_last=False)
            try:
                for mode in modes:
                    row = bench_config(
                        env,
                        rom,
                        n,
                        mode,
                        tables[n],
                        args.steps,
                        args.trials,
                        requested_warmups,
                        args.target_seconds,
                        args.min_warmup_frames,
                        args.cold,
                    )
                    steps = row["steps"]
                    results.append(row)
                    if not args.json:
                        print(
                            f"  {rom} N={n:3d} {mode:8s}: "
                            f"{row['frames_per_s']:>10,.0f} frames/s  "
                            f"{row['env_steps_per_s']:>9,.0f} env-steps/s  "
                            f"(median {row['median_ms']:.2f} ms, {steps} steps)",
                            file=sys.stderr,
                        )
            finally:
                del env

    payload = {
        "environment": env_info,
        "config": {
            "roms": roms,
            "rom_dir": str(rom_dir),
            "ns": ns,
            "modes": modes,
            "trials": args.trials,
            "warmups": requested_warmups,
            "min_warmup_frames": args.min_warmup_frames,
            "settle_frames_per_env": 0 if args.cold else DEFAULT_SETTLE_FRAMES,
            "cold": args.cold,
            "steps_override": args.steps,
            "target_seconds": args.target_seconds,
        },
        "results": results,
    }

    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(
            f"CPU: {env_info['cpu_model']} ({env_info['cpu_count']} CPUs, "
            f"pinned={pinned})  Python {env_info['python']}  "
            f"NumPy {env_info['numpy']}\n"
        )
        print(
            "| ROM | N | mode | frames/step | render_last | steps | "
            "warmups | warmup frames/env | settle frames/env | env-steps/s | "
            "frames/s | median ms | trials | cold |"
        )
        print(
            "| --- | --: | --- | --: | --: | --: | --: | --: | --: | --: | --: | "
            "--: | --: | --- |"
        )
        for r in results:
            print(
                f"| {r['rom']} | {r['n']} | {r['mode']} | {r['frames_per_step']} | "
                f"{r['render_last']} | {r['steps']} | "
                f"{r['warmups_effective']} | {r['warmup_frames_per_env']} | "
                f"{r['settle_frames']} | "
                f"{r['env_steps_per_s']:,.0f} | "
                f"{r['frames_per_s']:,.0f} | {r['median_ms']:.2f} | "
                f"{len(r['trials_ms'])} | {r['cold']} |"
            )
        print(f"\nHeadless FPS vs {TARGET_FPS:,} target:")
        for rom in roms:
            cells = []
            for r in results:
                if r["rom"] == rom and r["mode"] == "headless":
                    verdict = "PASS" if r["frames_per_s"] >= TARGET_FPS else "FAIL"
                    cells.append(f"N={r['n']}: {r['frames_per_s']:,.0f} {verdict}")
            if cells:
                print(f"- {rom}: " + "  ".join(cells))
        if any(r["done_seen"] for r in results):
            print(
                "\nwarning: a trial ended with a done flag set; the full action "
                "schedule was still timed",
                file=sys.stderr,
            )

    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(payload, indent=2) + "\n")

    if args.require_target:
        missed = [
            r
            for r in results
            if r["mode"] == "headless" and r["frames_per_s"] < TARGET_FPS
        ]
        if missed:
            print(
                f"\n{len(missed)} headless config(s) below {TARGET_FPS:,} frames/s",
                file=sys.stderr,
            )
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
