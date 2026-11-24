#!/usr/bin/env python3
"""Cutscene panels: art/intro-N.png (160x80) -> src/pics.c and src/pics.h.

Each panel is fitted to what a Game Boy Color background can show (see picture.py) and stored in
its own ROM bank beside the routine that draws it. The game addresses background tiles from 0x8000,
so VRAM bank 0 below index 128 is the sprites. A panel's tiles go in VRAM bank 1 above the font and
HUD, and any that don't fit go in bank 0 from index 192, above the largest act tileset.
"""
import glob
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from picture import PALS, convert, twobpp  # noqa: E402

ROOT = os.path.dirname(HERE)


def arr(name, ctype, vals, per=16):
    rows = [", ".join(str(v) for v in vals[i:i + per]) for i in range(0, len(vals), per)]
    return f"static const {ctype} {name}[] = {{\n    " + ",\n    ".join(rows) + "\n};\n"


def main():
    import re
    gfx = open(os.path.join(ROOT, "src", "gfx.h")).read()
    ui = int(re.search(r"#define UI_TILE_COUNT (\d+)", gfx).group(1))
    acts = max(int(v) for v in re.findall(r"#define [A-Z]+_TILE_COUNT (\d+)", gfx.replace("UI_TILE_COUNT", "").replace("SPRITE_TILE_COUNT", "")))
    if acts > 64:
        raise SystemExit("an act tileset now reaches past index 192: move the panels' overflow")
    high = 256 - ui                      # how many fit in bank 1
    slot = lambda t: (ui + t, 0x08) if t < high else (192 + t - high, 0)
    files = sorted(glob.glob(os.path.join(ROOT, "art", "intro-*.png")))
    c = ['#pragma bank 255\n#include <gb/gb.h>\n#include <gb/cgb.h>\n#include <string.h>\n#include "game.h"\n#include "pics.h"\n']
    entries = []
    for n, f in enumerate(files):
        pic = convert(f)
        count = len(pic["tiles"])
        if count > high + 64:
            raise SystemExit(f"{f}: {count} tiles, {high + 64} is the most a panel can use")
        tiles = [b for t in pic["tiles"] for b in twobpp(t)]
        tmap = [slot(t)[0] for t in pic["map"]]
        attr = [p | slot(t)[1] for p, t in zip(pic["attr"], pic["map"])]
        pals = [r | (g << 5) | (b << 10) for pal in pic["pals"] for r, g, b in pal]
        c.append(arr(f"p{n}_tiles", "uint8_t", tiles))
        c.append(arr(f"p{n}_map", "uint8_t", tmap, 20))
        c.append(arr(f"p{n}_attr", "uint8_t", attr, 20))
        c.append(arr(f"p{n}_pals", "uint16_t", pals, 4))
        entries.append(f"    {{{count}, p{n}_tiles, p{n}_map, p{n}_attr, p{n}_pals}}")
        print(f"{os.path.basename(f)}: {count} tiles")
    c.append("typedef struct { uint16_t count; const uint8_t *tiles, *map, *attr; const uint16_t *pals; } pic_t;\n")
    c.append("static const pic_t pics[] = {\n" + ",\n".join(entries) + "\n};\n")
    c.append(f"""
BANKREF(show_pic)
/* Draw panel n in the top ten rows. The screen should be faded out: this takes a few frames. */
void show_pic(uint8_t n) BANKED {{
    const pic_t *p = &pics[n];
    uint16_t hi = p->count > {high} ? {high} : p->count;
    VBK_REG = 1;
    set_bkg_data({ui}, (uint8_t)hi, p->tiles);
    if (p->count > {high}) {{
        VBK_REG = 0;
        set_bkg_data(192, (uint8_t)(p->count - {high}), p->tiles + {high} * 16);
    }}
    VBK_REG = 1;
    set_bkg_tiles(0, 0, 20, 10, p->attr);
    VBK_REG = 0;
    set_bkg_tiles(0, 0, 20, 10, p->map);
    memcpy(pal_bg, p->pals, {PALS * 4 * 2});
}}
""")
    open(os.path.join(ROOT, "src", "pics.c"), "w").write("\n".join(c))
    open(os.path.join(ROOT, "src", "pics.h"), "w").write(
        f"#ifndef PICS_H\n#define PICS_H\n#include <gb/gb.h>\n#define PIC_COUNT {len(files)}\n"
        "BANKREF_EXTERN(show_pic)\nvoid show_pic(uint8_t n) BANKED;\n#endif\n")


if __name__ == "__main__":
    main()
