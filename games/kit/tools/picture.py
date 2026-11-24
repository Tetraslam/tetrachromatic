#!/usr/bin/env python3
"""Turn a picture into a Game Boy Color cutscene panel.

The panel is 160x80: 20x10 tiles. A GBC background tile can only use the four colours of one
palette, and a panel gets six palettes (the other two belong to the story text and the HUD).
So every 8x8 tile picks one of six four-colour palettes, and the six palettes are chosen
together so the whole picture loses as little as possible.

  picture.py IN.png OUT.png            fit the picture and write what the Game Boy will show
  from picture import convert          -> tiles, map, attrs, palettes for gfx.py
"""
import sys

import numpy as np
from PIL import Image

W, H, TW, TH = 160, 80, 20, 10
PALS, COLS = 6, 4


def to555(rgb):
    """Snap to the 15-bit colour the hardware has."""
    return (np.asarray(rgb, dtype=np.float64) / 255 * 31).round()


def kmeans(px, k, seed, rounds=12):
    rng = np.random.default_rng(seed)
    uniq = np.unique(px, axis=0)
    if len(uniq) <= k:
        return np.vstack([uniq, np.repeat(uniq[-1:], k - len(uniq), axis=0)])
    c = uniq[rng.choice(len(uniq), k, replace=False)].astype(np.float64)
    for _ in range(rounds):
        d = ((px[:, None, :] - c[None, :, :]) ** 2).sum(-1)
        lab = d.argmin(1)
        for j in range(k):
            if (lab == j).any():
                c[j] = px[lab == j].mean(0)
            else:
                c[j] = px[d.min(1).argmax()]
    return c.round()


def cost(tile, pal):
    """Error if this tile (64x3) is drawn with this palette (4x3), and which colour each pixel takes."""
    d = ((tile[:, None, :] - pal[None, :, :]) ** 2).sum(-1)
    return d.min(1).sum(), d.argmin(1)


def convert(path, tries=6):
    """The fit depends on where it starts, so try a few starts and keep the closest."""
    best = None
    for seed in range(tries):
        pic = convert_once(path, seed * 17)
        if best is None or pic["error"] < best["error"]:
            best = pic
    return best


def convert_once(path, seed=0, rounds=10):
    im = Image.open(path).convert("RGB")
    # crop to 2:1 around the middle, then shrink with area averaging so chunky art stays chunky
    w, h = im.size
    if w / h > 2:
        x = (w - 2 * h) // 2
        im = im.crop((x, 0, x + 2 * h, h))
    else:
        y = (h - w // 2) // 2
        im = im.crop((0, y, w, y + w // 2))
    im = im.resize((W, H), Image.BOX)
    px = to555(np.asarray(im))                      # H, W, 3 in 0..31
    tiles = px.reshape(TH, 8, TW, 8, 3).transpose(0, 2, 1, 3, 4).reshape(TH * TW, 64, 3)

    # start: group tiles by their average colour, one palette per group
    means = tiles.mean(1)
    centres = kmeans(means, PALS, seed)
    assign = ((means[:, None, :] - centres[None, :, :]) ** 2).sum(-1).argmin(1)
    pals = np.zeros((PALS, COLS, 3))
    for _ in range(rounds):
        for p in range(PALS):
            mine = tiles[assign == p].reshape(-1, 3)
            pals[p] = kmeans(mine, COLS, seed + p) if len(mine) else pals[p]
        new = np.array([np.argmin([cost(t, pals[p])[0] for p in range(PALS)]) for t in tiles])
        if (new == assign).all():
            break
        assign = new
    index = np.array([cost(t, pals[assign[i]])[1] for i, t in enumerate(tiles)])  # 200, 64 in 0..3

    # identical tiles share one slot
    seen, data, tmap = {}, [], []
    for i in range(TH * TW):
        key = index[i].tobytes()
        if key not in seen:
            seen[key] = len(data)
            data.append(index[i].reshape(8, 8))
        tmap.append(seen[key])
    error = sum(cost(t, pals[assign[i]])[0] for i, t in enumerate(tiles))
    return {"tiles": data, "map": tmap, "attr": assign.tolist(), "pals": pals.astype(int).tolist(), "error": float(error)}


def render(pic, scale=1):
    out = np.zeros((H, W, 3), dtype=np.uint8)
    for i in range(TH * TW):
        ty, tx = divmod(i, TW)
        pal = np.array(pic["pals"][pic["attr"][i]])
        # what a GBC screen roughly does to 5-bit colour
        out[ty * 8:ty * 8 + 8, tx * 8:tx * 8 + 8] = (pal[pic["tiles"][pic["map"][i]]] * 255 // 31).astype(np.uint8)
    im = Image.fromarray(out)
    return im.resize((W * scale, H * scale), Image.NEAREST) if scale > 1 else im


def twobpp(tile):
    """8x8 of 0..3 -> the 16 bytes the hardware wants."""
    out = []
    for row in tile:
        lo = hi = 0
        for v in row:
            lo = (lo << 1) | (int(v) & 1)
            hi = (hi << 1) | (int(v) >> 1)
        out += [lo, hi]
    return out


if __name__ == "__main__":
    pic = convert(sys.argv[1])
    render(pic, 6).save(sys.argv[2])
    print(f"{len(pic['tiles'])} tiles, {PALS} palettes")
