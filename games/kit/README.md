# Kit's Way Home

Kit, the fox from the [omarchy-familiar](https://github.com/tetraslam/omarchy-familiar) status bar,
pounces after a cursor and falls off the bar into the woods. Get him back to Tetra at the summit cabin.
About 20 minutes, Game Boy Color only.

| act | play | rooms |
| --- | --- | --- |
| Woods | real-time: wasps, charging boars, log bridges, the Owl | 5 |
| Caves | puzzles: boulders and plates, ice, crystal switches | 5 |
| Mountains | RTS: chop, build, then hold the den against wolves | 2 missions |

Secret: every time Tetra wiggled the mouse looking for Kit, another cursor fell off the screen. Six stray
cursors hide in the woods and caves (one behind cracked rock, one past the crystal blocks, ...). They
skitter away when Kit walks up, so line up and pounce. START shows how many Kit has; the ending changes
if he finds all six. The count is saved, and NEW GAME starts the hunt over.

Controls: D-pad moves, A pounces (breaks cracked rock, stuns foes, toggles crystals), B reads signs,
SELECT resets a room, START pauses. In the RTS: A selects a friend and gives orders, B deselects,
SELECT cycles friends. Progress saves at the start of each act, and each act's story screen shows a password (SELECT on the title screen to enter one) in case a reflash wipes the save.

## Build

```sh
make            # build/kit.gbc (GBDK-2020 from the ModRetro Chromatic toolchain)
make GBDK=~/.local/share/gbdk-4.5.0   # or point at any GBDK-2020 install
```

GBDK-2020 4.5.0 reproduces `roms/kits-way-home.gbc` byte for byte. 4.6.0 builds a working ROM too, but its
SDCC miscompiled `load_room` (cracked rock never broke, pushed blocks left copies behind); the code now
avoids that pattern, but 4.5.0 is the tested toolchain.

Art, rooms, and music are Python sources in `tools/` that generate C:

- `tools/art.py`: every sprite, tile, palette, and the font as ASCII art
- `tools/content.py`: room maps, enemies, signs, stray cursors, RTS missions. Every puzzle room is checked
  by a BFS solver at build time, and so is the path to every cursor; the build fails if either is
  unreachable. Solutions go to `build/solutions.json` (rooms by index, cursors as `c0`..`c5`).
- `tools/music.py`: the six songs

`python3 tools/preview.py` renders the art to PNG sheets.

## Playtest headlessly

`tools/play.py` drives the ROM in PyBoy from a script and saves one montage PNG. It reads Kit's
position and the room from RAM (via `build/kit.noi`), so scripts can `goto X Y` by cell, `solve N` to
replay a room's solver solution in the real engine, `owlbot` to fight the boss, `solve cN` then `catch`
to reach a stray cursor and pounce it, and `cur X Y a` / `pick N` to drive the RTS. `noen` clears a
room's foes (cursors stay), and `poke won 1` skips an RTS mission when you only want the ending.

```sh
PY=~/.local/share/modretro-chromatic/toolchain/.local/pyboy-venv/bin/python
$PY -I tools/play.py build/kit.gbc /tmp/shots.png "wait 200" "tap start 150" "shot"
```

Save states break whenever the ROM is rebuilt (the RAM layout moves), so regenerate them from boot.

## Layout

Bank 0 holds the engine core, text, and sound (the music player runs in the VBlank interrupt). Bank 1
holds tile data, bank 2 the room engine with its rooms, bank 3 the RTS, missions, and the ending.
