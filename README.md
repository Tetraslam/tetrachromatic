# tetrachromatic

Game Boy Color games for the ModRetro Chromatic (Codex Edition), built from
OpenCode with the `modretro-chromatic` MCP server and the `chromatic` skill
(both in [rice](https://github.com/Tetraslam/rice)).

```
games/<name>/   one game per folder: GB Studio project or GBDK C (build/ is ignored)
shared/         palettes, sprites, and sfx reused across games
roms/           built cartridges worth keeping
```

`opencode.json` enables the MCP server for this repo only and sets the
workspace root, so any project under `games/` can be selected by path.

## Games

| game | origin | notes |
| --- | --- | --- |
| [kit](games/kit) | original, GBDK C | Kit's Way Home: woods, caves, RTS mountains, 6 stray cursors. ~20 min |
| [signal-lost](games/signal-lost) | plugin sample (`dogfood-signal-lost`) | pipeline test: build, emulator, flash |
