#!/usr/bin/env python3
"""Kit's Way Home: ASCII art -> GBC tile data (src/gfx.c, src/gfx.h).

Sprites are 16x16 frames drawn with '.123' (0 = transparent) and stored for
8x16 sprite mode as [left-top, left-bottom, right-top, right-bottom].
Background metatiles are 16x16 with '0123', grouped per act; tiles are
deduplicated and loaded at VRAM bank 0 index 128+. The font and HUD live in
VRAM bank 1 from index 0.
"""
import os, sys
sys.path.insert(0, os.path.dirname(__file__))
from art import SPRITES, SPRITE_PALETTES, ACTS, FONT, FONT_CHARS, UI_TILES, UI_PALETTE

ROOT = os.path.join(os.path.dirname(__file__), "..")


def rgb15(h):
    h = h.lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return (r >> 3) | ((g >> 3) << 5) | ((b >> 3) << 10)


def tile2bpp(rows):
    out = []
    for r in rows:
        assert len(r) == 8, r
        lo = hi = 0
        for i, ch in enumerate(r):
            v = 0 if ch in ".0 " else int(ch)
            lo |= (v & 1) << (7 - i)
            hi |= ((v >> 1) & 1) << (7 - i)
        out += [lo, hi]
    return out


def split16(img, name):
    assert len(img) == 16 and all(len(r) == 16 for r in img), f"{name}: need 16x16, got {len(img)}x{[len(r) for r in img]}"
    q = lambda r0, c0: [img[r][c0:c0 + 8] for r in range(r0, r0 + 8)]
    return q(0, 0), q(8, 0), q(0, 8), q(8, 8)  # TL, BL, TR, BR


def carr(name, data, typ="uint8_t"):
    body = ",".join(str(x) for x in data)
    return f"const {typ} {name}[{len(data)}] = {{{body}}};\n"


def main():
    c = ['#include "gfx.h"\n']
    ct = ['#pragma bank 1\n#include <gb/gb.h>\n#include "gfx.h"\nBANKREF(gfx_tiles)\n']
    h = ["#ifndef GFX_H\n#define GFX_H\n#include <stdint.h>\n#include <gb/gb.h>\nBANKREF_EXTERN(gfx_tiles)\n"]

    # Sprites
    stiles = []
    for idx, (name, pal, img) in enumerate(SPRITES):
        tl, bl, tr, br = split16(img, name)
        for t in (tl, bl, tr, br):
            stiles += tile2bpp(t)
        h.append(f"#define SPR_{name} {idx * 4}\n#define SPAL_{name} {pal}\n")
    assert len(stiles) // 16 <= 128, f"too many sprite tiles: {len(stiles)//16}"
    ct.append(carr("sprite_tiles", stiles))
    h.append(f"#define SPRITE_TILE_COUNT {len(stiles)//16}\nextern const uint8_t sprite_tiles[];\n")
    spal = []
    for p in SPRITE_PALETTES:
        spal += [rgb15(x) for x in p]
    c.append(carr("sprite_palettes", spal, "uint16_t"))
    h.append("extern const uint16_t sprite_palettes[];\n")

    # Background acts
    for act_name, act in ACTS.items():
        tiles, index = [], {}
        meta, attr, flags, names = [], [], [], []
        for mi, (mname, pal, fl, img) in enumerate(act["metatiles"]):
            parts = split16(img, f"{act_name}.{mname}")
            order = (parts[0], parts[2], parts[1], parts[3])  # TL, TR, BL, BR
            for t in order:
                key = tuple(t)
                if key not in index:
                    index[key] = len(tiles)
                    tiles.append(t)
                meta.append(128 + index[key])
            attr.append(pal)
            flags.append(fl)
            names.append(mname)
            h.append(f"#define MT_{act_name.upper()}_{mname} {mi}\n")
        assert len(tiles) <= 128, f"{act_name}: {len(tiles)} tiles"
        data = []
        for t in tiles:
            data += tile2bpp(t)
        ct.append(carr(f"{act_name}_tiles", data))
        c.append(carr(f"{act_name}_meta", meta))
        c.append(carr(f"{act_name}_attr", attr))
        c.append(carr(f"{act_name}_flags", flags))
        pals = []
        for p in act["palettes"]:
            pals += [rgb15(x) for x in p]
        while len(pals) < 28:
            pals += pals[:4]
        c.append(carr(f"{act_name}_pals", pals, "uint16_t"))
        h.append(f"#define {act_name.upper()}_TILE_COUNT {len(tiles)}\n#define {act_name.upper()}_MT_COUNT {len(meta)//4}\n")
        for k in ("tiles", "meta", "attr", "flags"):
            h.append(f"extern const uint8_t {act_name}_{k}[];\n")
        h.append(f"extern const uint16_t {act_name}_pals[];\n")
        print(f"{act_name}: {len(act['metatiles'])} metatiles, {len(tiles)} tiles")

    # Font + UI (bank 1)
    ftiles = []
    for ch in FONT_CHARS:
        g = FONT[ch]
        rows = [(r + "........")[:8] for r in g] + ["........"] * (8 - len(g))
        ftiles += tile2bpp([r.replace("#", "3") for r in rows])
    for name, rows in UI_TILES:
        h.append(f"#define UI_{name} {len(ftiles)//16}\n")
        ftiles += tile2bpp(rows)
    ct.append(carr("ui_tiles", ftiles))
    c.append(carr("ui_palette", [rgb15(x) for x in UI_PALETTE], "uint16_t"))
    c.append(f'const char font_chars[] = "{FONT_CHARS.replace(chr(92), chr(92)*2)}";\n')
    h.append(f"#define UI_TILE_COUNT {len(ftiles)//16}\nextern const uint8_t ui_tiles[];\nextern const uint16_t ui_palette[];\nextern const char font_chars[];\n")
    h.append("#endif\n")

    with open(os.path.join(ROOT, "src", "gfx.c"), "w") as f:
        f.write("".join(c))
    with open(os.path.join(ROOT, "src", "gfx_tiles.c"), "w") as f:
        f.write("".join(ct))
    with open(os.path.join(ROOT, "src", "gfx.h"), "w") as f:
        f.write("".join(h))
    print(f"sprites: {len(SPRITES)} frames, {len(stiles)//16} tiles; ui: {len(ftiles)//16} tiles")


if __name__ == "__main__":
    main()
