#!/usr/bin/env python3
"""Render art previews to PNG (stdlib only): sprites and each act's metatiles."""
import os, sys, zlib, struct
sys.path.insert(0, os.path.dirname(__file__))
from art import SPRITES, SPRITE_PALETTES, ACTS

OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/kit-preview"
SCALE = 4


def hexrgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def png(path, w, h, px):
    raw = b"".join(b"\x00" + bytes(c for p in px[y * w:(y + 1) * w] for c in p) for y in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    open(path, "wb").write(data)


def sheet(items, path, cols=8, bg=(40, 40, 60)):
    rows = (len(items) + cols - 1) // cols
    cw = 18
    w, h = cols * cw * SCALE, rows * cw * SCALE
    px = [bg] * (w * h)
    for n, (img, pal) in enumerate(items):
        ox, oy = (n % cols) * cw + 1, (n // cols) * cw + 1
        for y, row in enumerate(img):
            for x, ch in enumerate(row):
                if ch in ". ":
                    continue
                col = pal[int(ch)]
                for sy in range(SCALE):
                    for sx in range(SCALE):
                        px[((oy + y) * SCALE + sy) * w + (ox + x) * SCALE + sx] = col
    png(path, w, h, px)


os.makedirs(OUT, exist_ok=True)
sheet([(img, [hexrgb(c) for c in SPRITE_PALETTES[p]]) for _, p, img in SPRITES], f"{OUT}/sprites.png")
for name, act in ACTS.items():
    pals = [[hexrgb(c) for c in p] for p in act["palettes"]]
    sheet([(img, pals[p]) for _, p, _, img in act["metatiles"]], f"{OUT}/{name}.png")
print(OUT)
