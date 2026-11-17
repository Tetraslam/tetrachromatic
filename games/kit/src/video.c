#include <string.h>
#include "game.h"
#include "gfx.h"

uint8_t cur_act = 255;
uint16_t pal_bg[32];
uint16_t pal_spr[32];
uint8_t keys, pressed;

static const uint8_t *const act_tiles[3] = {woods_tiles, caves_tiles, mountains_tiles};
static const uint8_t act_tile_count[3] = {WOODS_TILE_COUNT, CAVES_TILE_COUNT, MOUNTAINS_TILE_COUNT};
static const uint8_t *const act_meta[3] = {woods_meta, caves_meta, mountains_meta};
static const uint8_t *const act_attr[3] = {woods_attr, caves_attr, mountains_attr};
static const uint16_t *const act_pals[3] = {woods_pals, caves_pals, mountains_pals};

static uint16_t tmp[32];
static uint8_t seed = 0x5A;

uint8_t rnd8(void) {
    seed ^= seed << 3;
    seed ^= seed >> 5;
    seed ^= seed << 1;
    seed += DIV_REG;
    return seed;
}

void read_keys(void) {
    uint8_t k = joypad();
    pressed = k & ~keys;
    keys = k;
}

void frame(void) {
    wait_vbl_done();
}

void video_init(void) {
    DISPLAY_OFF;
    LCDC_REG = LCDCF_OFF | LCDCF_WIN9C00 | LCDCF_BG8000 | LCDCF_BG9800 | LCDCF_OBJ16 | LCDCF_OBJON | LCDCF_BGON;
    {
        uint8_t save = CURRENT_BANK;
        SWITCH_ROM(BANK(gfx_tiles));
        set_sprite_data(0, SPRITE_TILE_COUNT, sprite_tiles);
        VBK_REG = 1;
        set_bkg_data(0, UI_TILE_COUNT, ui_tiles);
        VBK_REG = 0;
        SWITCH_ROM(save);
    }
    memcpy(pal_spr, sprite_palettes, sizeof(pal_spr));
    memcpy(&pal_bg[28], ui_palette, 8);
    hide_all_sprites();
    SCX_REG = 0;
    SCY_REG = 0;
    WX_REG = 7;
    WY_REG = 144;
    text_init();
    apply_palettes(4);
    DISPLAY_ON;
}

void load_act(uint8_t act) {
    if (act != cur_act) {
        wait_vbl_done();
        uint8_t save = CURRENT_BANK;
        DISPLAY_OFF;
        SWITCH_ROM(BANK(gfx_tiles));
        set_bkg_data(128, act_tile_count[act], act_tiles[act]);
        SWITCH_ROM(save);
        DISPLAY_ON;
        cur_act = act;
    }
    memcpy(pal_bg, act_pals[act], 56);
}

void apply_palettes(uint8_t dark) {
    uint8_t i;
    uint16_t c;
    uint8_t r, g, b, k = 4 - dark;
    for (i = 0; i < 32; i++) {
        c = pal_bg[i];
        r = c & 31; g = (c >> 5) & 31; b = (c >> 10) & 31;
        if (dark) { r = (r * k) >> 2; g = (g * k) >> 2; b = (b * k) >> 2; }
        tmp[i] = r | ((uint16_t)g << 5) | ((uint16_t)b << 10);
    }
    set_bkg_palette(0, 8, tmp);
    for (i = 0; i < 32; i++) {
        c = pal_spr[i];
        r = c & 31; g = (c >> 5) & 31; b = (c >> 10) & 31;
        if (dark) { r = (r * k) >> 2; g = (g * k) >> 2; b = (b * k) >> 2; }
        tmp[i] = r | ((uint16_t)g << 5) | ((uint16_t)b << 10);
    }
    set_sprite_palette(0, 8, tmp);
}

void fade_out(void) {
    uint8_t s, f;
    for (s = 1; s <= 4; s++) {
        apply_palettes(s);
        for (f = 0; f < 3; f++) wait_vbl_done();
    }
}

void fade_in(void) {
    uint8_t s, f;
    for (s = 4; s > 0; s--) {
        apply_palettes(s - 1);
        for (f = 0; f < 3; f++) wait_vbl_done();
    }
}

static uint8_t attrbuf[4];

void draw_mt(uint8_t cx, uint8_t cy, uint8_t mt) {
    uint8_t a = act_attr[cur_act][mt];
    attrbuf[0] = attrbuf[1] = attrbuf[2] = attrbuf[3] = a;
    set_bkg_tiles(cx << 1, cy << 1, 2, 2, act_meta[cur_act] + (mt << 2));
    VBK_REG = 1;
    set_bkg_tiles(cx << 1, cy << 1, 2, 2, attrbuf);
    VBK_REG = 0;
}

void draw_map(const uint8_t *m) {
    uint8_t x, y;
    for (y = 0; y < MAP_H; y++)
        for (x = 0; x < MAP_W; x++)
            draw_mt(x, y, *m++);
}

void spr16(uint8_t slot, uint8_t x, uint8_t y, uint8_t tile, uint8_t prop) {
    if (prop & S_FLIPX) {
        set_sprite_tile(slot, tile + 2);
        set_sprite_tile(slot + 1, tile);
    } else {
        set_sprite_tile(slot, tile);
        set_sprite_tile(slot + 1, tile + 2);
    }
    set_sprite_prop(slot, prop);
    set_sprite_prop(slot + 1, prop);
    move_sprite(slot, x + 8, y + 16);
    move_sprite(slot + 1, x + 16, y + 16);
}

void hide16(uint8_t slot) {
    move_sprite(slot, 0, 0);
    move_sprite(slot + 1, 0, 0);
}

void hide_all_sprites(void) {
    uint8_t i;
    for (i = 0; i < 40; i++) move_sprite(i, 0, 0);
}
