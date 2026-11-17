GBDK ?= $(HOME)/.local/share/modretro-chromatic/toolchain/.local/gbdk
LCC = $(GBDK)/bin/lcc
PY = python3 -I

# MBC5 + RAM + battery (0x1B), 1 RAM bank, CGB-only, title KITSWAYHOME
LCCFLAGS = -Wa-l -Wl-m -Wl-j -Wm-yC -Wm-ynKITSWAYHOME -Wl-yt0x1B -Wl-ya1 -Wl-yo4 -autobank
CFLAGS = -Wf--max-allocs-per-node50000 -Wf--opt-code-size

GEN = src/gfx.c src/gfx_tiles.c src/gfx.h src/rooms.c src/missions.c src/rooms.h src/music.c
SRC = src/main.c src/video.c src/text.c src/sound.c src/room.c src/rts.c src/gfx.c src/rooms.c src/missions.c src/gfx_tiles.c src/music.c
ROM = build/kit.gbc

all: $(ROM)

src/gfx.c src/gfx_tiles.c src/gfx.h: tools/gfx.py tools/art.py
	$(PY) tools/gfx.py

src/rooms.c src/missions.c src/rooms.h: tools/content.py tools/art.py
	$(PY) tools/content.py

src/music.c: tools/music.py
	$(PY) tools/music.py

$(ROM): $(GEN) $(SRC) src/game.h
	mkdir -p build
	$(LCC) $(LCCFLAGS) $(CFLAGS) -o $@ $(SRC)

clean:
	rm -rf build src/gfx.c src/gfx_tiles.c src/gfx.h src/rooms.c src/missions.c src/rooms.h src/music.c

.PHONY: all clean
