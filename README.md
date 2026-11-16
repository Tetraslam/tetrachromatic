# tetrachromatic

Game Boy Color games for the ModRetro Chromatic (Codex Edition), built from
OpenCode with the `modretro-chromatic` MCP server and the `chromatic` skill
(both in [rice](https://github.com/Tetraslam/rice)).

```
games/<name>/   one GB Studio project per folder (build/ is ignored)
shared/         palettes, sprites, and sfx reused across games
roms/           built cartridges worth keeping (<name>.gb)
```

`opencode.json` enables the MCP server for this repo only and sets the
workspace root, so any project under `games/` can be selected by path.

## Games

| game | origin | notes |
| --- | --- | --- |
| [signal-lost](games/signal-lost) | plugin sample (`dogfood-signal-lost`) | pipeline test: build, emulator, flash |
