# Kit's Way Home

Kit, the fox from the [omarchy-familiar](https://github.com/tetraslam/omarchy-familiar) status bar,
pounces after a cursor and falls off the bar into the woods. Get him back to Tetra at the summit cabin.
About 20 minutes, Game Boy Color only.

| act | play | rooms |
| --- | --- | --- |
| Woods | real-time: wasps, charging boars, log bridges, the Owl | 5 |
| Caves | puzzles: boulders and plates, ice, crystal switches | 5 |
| Mountains | RTS: chop, build, then hold the den against wolves | 2 missions |

Controls: D-pad moves, A pounces (breaks cracked rock, stuns foes, toggles crystals), B reads signs,
SELECT resets a room, START pauses. In the RTS: A selects a friend and gives orders, B deselects,
SELECT cycles friends. Progress saves at the start of each act. If a reflash wipes the save, press SELECT on the title screen (unlisted) and enter MOSS (caves), PINE (bridge mission), or HOWL (wolf defense).

## Build

```sh
make            # build/kit.gbc (GBDK-2020 from the ModRetro Chromatic toolchain)
```

Art, rooms, and music are Python sources in `tools/` that generate C:

- `tools/art.py`: every sprite, tile, palette, and the font as ASCII art
- `tools/content.py`: room maps, enemies, signs, RTS missions. Every puzzle room is checked by a BFS
  solver at build time; the build fails if one is unsolvable. Solutions go to `build/solutions.json`.
- `tools/music.py`: the six songs
- `tools/pics.py`: the intro's cutscene panels, from `art/intro-N.png` (160x80). `tools/picture.py` fits each one to
  what a Game Boy Color background can show: every 8x8 tile picks one of six four-colour palettes, chosen together.
  Needs numpy and pillow, so it runs with the emulator venv's python (`PICPY` in the Makefile)

`python3 tools/preview.py` renders the art to PNG sheets.

## Playtest headlessly

`tools/play.py` drives the ROM in PyBoy from a script and saves one montage PNG. It reads Kit's
position and the room from RAM (via `build/kit.noi`), so scripts can `goto X Y` by cell, `solve N` to
replay a room's solver solution in the real engine, `owlbot` to fight the boss, and `cur X Y a` /
`pick N` to drive the RTS.

```sh
PY=~/.local/share/modretro-chromatic/toolchain/.local/pyboy-venv/bin/python
$PY -I tools/play.py build/kit.gbc /tmp/shots.png "wait 200" "tap start 150" "shot"
```

`tools/record.py` records a scripted run as video, every frame at 60 a second with the game's own sound:

```sh
$PY -I tools/record.py build/kit.gbc intro.mp4 --skip 125 "wait 250" "tap start 160" "tap a 200"
```

Save states break whenever the ROM is rebuilt (the RAM layout moves), so regenerate them from boot.

## Layout

Bank 0 holds the engine core, text, and sound (the music player runs in the VBlank interrupt). Bank 1
holds tile data, bank 2 the room engine with its rooms, bank 3 the RTS, missions, and the ending.
