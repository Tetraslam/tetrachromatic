#!/usr/bin/env python3
"""Record the ROM being played from a script: every frame and the game's own sound.

usage: record.py ROM OUT.mp4 [--scale 7] [--skip FRAMES] "wait N" "tap BTN [N]" "hold BTN[+BTN] N" ...

The picture is the Game Boy's pixels scaled by a whole number and nothing else, at 60 frames a
second. `tap` presses for four frames and then waits N. --skip drops frames from the start (the
blank moment before the title). Needs ffmpeg and the toolchain's PyBoy venv.
"""
import os
import subprocess
import sys
import tempfile

import numpy as np
from pyboy import PyBoy

RATE = 48000


def main():
    args = sys.argv[1:]
    rom, out = args[0], args[1]
    scale, skip, script = 7, 0, []
    i = 2
    while i < len(args):
        if args[i] == "--scale":
            scale = int(args[i + 1]); i += 2
        elif args[i] == "--skip":
            skip = int(args[i + 1]); i += 2
        else:
            script.append(args[i]); i += 1
    pb = PyBoy(rom, window="null", cgb=True, sound_emulated=True, sound_sample_rate=RATE)
    w, h = 160 * scale, 144 * scale
    pcm = tempfile.NamedTemporaryFile(suffix=".pcm", delete=False)
    video = tempfile.NamedTemporaryFile(suffix=".mp4", delete=False).name
    enc = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", "160x144", "-r", "60", "-i", "-",
         "-vf", f"scale={w}:{h}:flags=neighbor", "-c:v", "libx264", "-preset", "slow", "-crf", "12", "-pix_fmt", "yuv420p", video],
        stdin=subprocess.PIPE)
    n = 0

    def tick(frames=1):
        nonlocal n
        for _ in range(frames):
            pb.tick(1, True, True)
            n += 1
            if n > skip:
                enc.stdin.write(pb.screen.ndarray.tobytes())
                pcm.write(np.ascontiguousarray(pb.sound.ndarray, dtype=np.int8).tobytes())

    for line in script:
        q = line.split()
        if q[0] == "wait":
            tick(int(q[1]))
        elif q[0] == "tap":
            pb.button_press(q[1]); tick(4); pb.button_release(q[1]); tick(int(q[2]) if len(q) > 2 else 20)
        elif q[0] == "hold":
            for b in q[1].split("+"):
                pb.button_press(b)
            tick(int(q[2]))
            for b in q[1].split("+"):
                pb.button_release(b)
            tick(1)
        else:
            raise SystemExit(f"unknown command: {line}")
    enc.stdin.close()
    enc.wait()
    pcm.close()
    pb.stop(save=False)
    # the emulator runs 59.73 frames a second and the file plays 60, so the sound is fitted to the picture
    secs = (n - skip) / 60
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", video, "-f", "s8", "-ar", str(RATE), "-ac", "2", "-i", pcm.name,
         "-filter_complex", f"[1:a]volume=12dB,atempo={60 / 59.7275:.6f},apad,atrim=0:{secs:.4f},afade=t=in:d=0.05,afade=t=out:st={secs - 0.4:.4f}:d=0.4[a]",
         "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out], check=True)
    os.unlink(video)
    os.unlink(pcm.name)
    print(f"{out}: {n - skip} frames, {secs:.1f}s, {w}x{h}")


if __name__ == "__main__":
    main()
