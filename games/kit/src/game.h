#ifndef GAME_H
#define GAME_H
#include <gb/gb.h>
#include <gb/cgb.h>
#include <stdint.h>

/* metatile flags (tools/art.py) */
#define F_SOLID 1
#define F_WATER 2
#define F_ICE 4
#define F_PUSH 8
#define F_PLATE 16
#define F_PICKUP 32
#define F_EXIT 64
#define F_POUNCE 128

/* enemy types (tools/content.py) */
#define E_NONE 0
#define E_WASP_H 1
#define E_WASP_V 2
#define E_BOAR_H 3
#define E_BOAR_V 4
#define E_BAT 5
#define E_OWL 6
#define E_CURSOR 7 /* a stray cursor: hops away from Kit, caught by a pounce */

#define ACT_WOODS 0
#define ACT_CAVES 1
#define ACT_MOUNTAINS 2

#define MAP_W 10
#define MAP_H 8

typedef struct {
    const uint8_t *map;
    const uint8_t *objs;
    uint8_t act;
    uint8_t exits[4]; /* N S E W */
    uint8_t next;
    uint8_t sx, sy;
    const char *sign;
    const char *intro;
    const char *name;
} Room;

typedef struct {
    const uint8_t *map;
    const uint8_t *units;
    const uint8_t *waves;
    uint8_t wood, bridge_cost, wall_cost;
    uint8_t timer;
    const char *name;
} Mission;

/* input */
extern uint8_t keys, pressed;
void read_keys(void);

/* video (video.c) */
extern uint8_t cur_act;
extern uint16_t pal_bg[32];
extern uint16_t pal_spr[32];
void video_init(void);
void load_act(uint8_t act);
void apply_palettes(uint8_t dark); /* 0 normal .. 4 black */
void fade_out(void);
void fade_in(void);
void draw_mt(uint8_t cx, uint8_t cy, uint8_t mt);
void draw_map(const uint8_t *m);
void spr16(uint8_t slot, uint8_t x, uint8_t y, uint8_t tile, uint8_t prop);
void hide16(uint8_t slot);
void hide_all_sprites(void);
void frame(void); /* wait for vblank */

/* text (text.c) */
void text_init(void);
uint8_t font_tile(char c);
void win_print(uint8_t x, uint8_t y, const char *s);
void bkg_print(uint8_t x, uint8_t y, const char *s);
void win_clear(uint8_t y0, uint8_t rows);
void say(const char *s);   /* dialog box, waits for A/B */
void story(const char *s); /* full screen text pages on black */
void print_num(uint8_t x, uint8_t y, uint8_t n, uint8_t win);
void hud_hide(void);
void hud_show(void);

/* sound (sound.c) */
void sound_init(void);
void music_play(uint8_t song);
void music_stop(void);
void music_tick(void);
#define SFX_POUNCE 0
#define SFX_HURT 1
#define SFX_PICKUP 2
#define SFX_PUSH 3
#define SFX_GATE 4
#define SFX_BLIP 5
#define SFX_CHOP 6
#define SFX_BUILD 7
#define SFX_BONK 8
#define SFX_WIN 9
#define SFX_CRYSTAL 10
#define SFX_BRIDGE 11
void sfx(uint8_t id);
#define SONG_WOODS 0
#define SONG_CAVES 1
#define SONG_MOUNTAIN 2
#define SONG_ENDING 3
#define SONG_BOSS 4
#define SONG_TITLE 5

/* modes */
uint8_t play_act(uint8_t act) BANKED; /* room.c (bank 2): 1 when the act is finished */
void draw_title_bg(void) BANKED;      /* room.c */
uint8_t play_mission(uint8_t m) BANKED; /* rts.c (bank 3): 1 when won */
void play_ending(void) BANKED;          /* rts.c */
extern void (*hud_draw)(void);

/* stray cursors (main.c): one bit per cursor, kept in SRAM */
extern uint8_t cursors;
void save_cursors(void);
uint8_t cursor_count(void);

/* misc */
extern uint8_t hearts;
#define MAX_HEARTS 3
uint8_t rnd8(void);

#endif
