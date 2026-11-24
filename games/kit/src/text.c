#include <string.h>
#include "game.h"
#include "gfx.h"
#include "pics.h"

#define ATTR_UI 0x0F    /* palette 7, VRAM bank 1 */
#define ATTR_NIGHT 0x0E /* palette 6, VRAM bank 1 */

static uint8_t fmap[64];
static uint8_t line[20];
void (*hud_draw)(void) = 0;

static const uint16_t night_pal[4] = {
    RGB8(0x1c, 0x1c, 0x2a), RGB8(0x3a, 0x3a, 0x50), RGB8(0xe0, 0x7b, 0x3c), RGB8(0xf4, 0xec, 0xd8)};

void text_init(void) {
    uint8_t i;
    for (i = 0; i < 64; i++) fmap[i] = 0;
    for (i = 0; font_chars[i]; i++) {
        uint8_t c = (uint8_t)font_chars[i];
        if (c >= 32 && c < 96) fmap[c - 32] = i;
    }
    VBK_REG = 1;
    fill_win_rect(0, 0, 20, 18, ATTR_UI);
    VBK_REG = 0;
    fill_win_rect(0, 0, 20, 18, 0);
}

uint8_t font_tile(char c) {
    uint8_t u = (uint8_t)c;
    if (u >= 'a' && u <= 'z') u -= 32;
    if (u < 32 || u >= 96) return 0;
    return fmap[u - 32];
}

static uint8_t to_line(const char *s) {
    uint8_t n = 0;
    while (*s && n < 20) line[n++] = font_tile(*s++);
    return n;
}

void win_print(uint8_t x, uint8_t y, const char *s) {
    uint8_t n = to_line(s);
    if (n) set_win_tiles(x, y, n, 1, line);
}

void bkg_print(uint8_t x, uint8_t y, const char *s) {
    uint8_t n = to_line(s);
    if (n) set_bkg_tiles(x, y, n, 1, line);
}

void print_num(uint8_t x, uint8_t y, uint8_t n, uint8_t win) {
    uint8_t t[3];
    t[0] = font_tile('0' + n / 100);
    t[1] = font_tile('0' + (n / 10) % 10);
    t[2] = font_tile('0' + n % 10);
    if (n < 100) {
        if (win) set_win_tiles(x, y, 2, 1, t + 1); else set_bkg_tiles(x, y, 2, 1, t + 1);
    } else {
        if (win) set_win_tiles(x, y, 3, 1, t); else set_bkg_tiles(x, y, 3, 1, t);
    }
}

void win_clear(uint8_t y0, uint8_t rows) {
    fill_win_rect(0, y0, 20, rows, 0);
}

void hud_hide(void) {
    WY_REG = 144;
    HIDE_WIN;
}

void hud_show(void) {
    win_clear(0, 6);
    WY_REG = 128;
    SHOW_WIN;
    if (hud_draw) hud_draw();
}

static uint8_t wait_ab(uint8_t ax, uint8_t ay, uint8_t win) {
    uint8_t t = 0, a = UI_ARROW, b = UI_BOX_B;
    for (;;) {
        frame();
        read_keys();
        t++;
        if (win) set_win_tiles(ax, ay, 1, 1, (t & 16) ? &b : &a);
        else set_bkg_tiles(ax, ay, 1, 1, (t & 16) ? &line[19] : &a);
        if (pressed & (J_A | J_B)) {
            sfx(SFX_BLIP);
            if (win) set_win_tiles(ax, ay, 1, 1, &b);
            return 1;
        }
    }
}

static void box(void) {
    uint8_t row[20];
    uint8_t i;
    row[0] = UI_BOX_TL; row[19] = UI_BOX_TR;
    for (i = 1; i < 19; i++) row[i] = UI_BOX_T;
    set_win_tiles(0, 0, 20, 1, row);
    row[0] = UI_BOX_L; row[19] = UI_BOX_R;
    for (i = 1; i < 19; i++) row[i] = 0;
    for (i = 1; i < 5; i++) set_win_tiles(0, i, 20, 1, row);
    row[0] = UI_BOX_BL; row[19] = UI_BOX_BR;
    for (i = 1; i < 19; i++) row[i] = UI_BOX_B;
    set_win_tiles(0, 5, 20, 1, row);
}

#define NO_ART 255
static uint8_t art = NO_ART; /* the panel showing, in an illustrated story */

/* Typewriter with word wrap. Shared by dialog (window) and story (background). */
static void typeset(const char *s, uint8_t win, uint8_t x0, uint8_t y0, uint8_t lines, uint8_t step,
                    uint8_t ax, uint8_t ay) {
    uint8_t x = x0, y = 0, l, i, t;
    while (*s) {
        if (*s == '\f') {
            wait_ab(ax, ay, win);
            if (win) fill_win_rect(1, 1, 18, 4, 0);
            else if (art != NO_ART) {
                /* a new page of an illustrated story brings its own panel */
                fade_out();
                fill_bkg_rect(0, 10, 20, 8, 0);
                show_pic(++art);
                fade_in();
            } else fill_bkg_rect(0, 1, 20, 16, 0);
            x = x0; y = 0; s++;
            continue;
        }
        if (*s == '\n') { x = x0; y++; s++; continue; }
        if (*s == ' ') { if (x != x0) x++; s++; continue; }
        for (l = 0; s[l] && s[l] != ' ' && s[l] != '\f' && s[l] != '\n'; l++) ;
        if (x + l > x0 + 18) { x = x0; y++; }
        if (y >= lines) {
            wait_ab(ax, ay, win);
            if (win) fill_win_rect(1, 1, 18, 4, 0);
            else if (art != NO_ART) fill_bkg_rect(0, 10, 20, 8, 0);
            else fill_bkg_rect(0, 1, 20, 16, 0);
            y = 0;
        }
        for (i = 0; i < l; i++) {
            t = font_tile(*s++);
            if (win) set_win_tiles(x, y0 + y * step, 1, 1, &t);
            else set_bkg_tiles(x, y0 + y * step, 1, 1, &t);
            x++;
            read_keys();
            if (!(keys & (J_A | J_B))) { frame(); }
            if ((i & 1) == 0 && !(keys & (J_A | J_B))) { }
        }
    }
    wait_ab(ax, ay, win);
}

void say(const char *s) {
    box();
    WY_REG = 96;
    SHOW_WIN;
    /* let a held button go so it doesn't skip the first page */
    do { frame(); read_keys(); } while (keys & (J_A | J_B));
    typeset(s, 1, 1, 1, 4, 1, 18, 5);
    hud_show();
    do { frame(); read_keys(); } while (keys & (J_A | J_B));
    pressed = 0;
}

/* Story pages with a picture above each: page k shows panel first + k. */
void story_art(const char *s, uint8_t first) {
    art = first;
    story(s);
    art = NO_ART;
}

void story(const char *s) {
    fade_out();
    hide_all_sprites();
    hud_hide();
    memcpy(&pal_bg[24], night_pal, 8);
    VBK_REG = 1;
    fill_bkg_rect(0, 0, 20, 18, ATTR_NIGHT);
    VBK_REG = 0;
    fill_bkg_rect(0, 0, 20, 18, 0);
    line[19] = 0;
    if (art != NO_ART) show_pic(art);
    fade_in();
    do { frame(); read_keys(); } while (keys & (J_A | J_B));
    if (art != NO_ART) typeset(s, 0, 1, 11, 3, 2, 18, 16);
    else typeset(s, 0, 1, 3, 6, 2, 18, 16);
    fade_out();
}
