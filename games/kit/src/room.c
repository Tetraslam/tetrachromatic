#pragma bank 2
#include <string.h>
#include "game.h"
#include "gfx.h"
#include "rooms.h"

extern void (*hud_draw)(void);

uint8_t hearts = MAX_HEARTS;

uint8_t cur[80];
static uint8_t base[80];
static const uint8_t *flags;
uint8_t room_i;
static uint8_t crystal, owl_beaten, intro_seen[2];
static uint8_t done_act;

/* Kit: sprite top-left in pixels; hitbox is x+3..x+12, y+9..y+15 */
int16_t kx, ky;
static int16_t entry_x, entry_y;
static uint8_t face, flip, anim, moving;
static uint8_t pounce_t, pounce_cd, invuln, push_t, push_cell;
static uint8_t slide, slide_dir, kb_t, ice_lock;
static int8_t kb_dx, kb_dy;
static uint8_t fc;

#define DIR_N 0
#define DIR_S 1
#define DIR_E 2
#define DIR_W 3
static const int8_t ddx[4] = {0, 0, 1, -1};
static const int8_t ddy[4] = {-1, 1, 0, 0};

/* enemies */
#define MAXE 6
typedef struct {
    uint8_t type, state, t, hp, frame;
    int16_t x, y;
    int16_t a, b; /* patrol bounds / swoop target */
    int8_t dx, dy;
    uint8_t flip;
} Enemy;
Enemy en[MAXE];
static uint8_t poof_t;
static int16_t poof_x, poof_y;

#define ES_PATROL 0
#define ES_CHARGE 1
#define ES_STUN 2
#define ES_DEAD 3
#define ES_SLEEP 4
#define ES_CHASE 5
#define ES_HOVER 6
#define ES_AIM 7
#define ES_SWOOP 8
#define ES_LANDED 9
#define ES_DAZED 10
#define ES_RISE 11

/* ------------------------------------------------------------------ helpers */

static uint8_t mt_floor(void) { return cur_act == ACT_WOODS ? MT_WOODS_GRASS : MT_CAVES_FLOOR; }

static uint8_t f_at(uint8_t i) { return flags[cur[i]]; }

static uint8_t cell_of(int16_t px, int16_t py) {
    if (px < 0 || py < 0 || px >= 160 || py >= 128) return 255;
    return (uint8_t)(((uint8_t)py >> 4) * MAP_W + ((uint8_t)px >> 4));
}

static void set_cell(uint8_t i, uint8_t mt) {
    cur[i] = mt;
    draw_mt(i % MAP_W, i / MAP_W, mt);
}

static uint8_t solid_px(int16_t px, int16_t py) {
    uint8_t c = cell_of(px, py);
    if (c == 255) return 0; /* off-screen handled by edge logic */
    return f_at(c) & F_SOLID;
}

/* does Kit's hitbox at (x,y) overlap a solid tile? returns the first solid cell + 1, or 0 */
static uint8_t box_hit(int16_t x, int16_t y) {
    int16_t l = x + 3, r = x + 12, t = y + 9, b = y + 15;
    uint8_t c;
    if (solid_px(l, t)) { c = cell_of(l, t); return c + 1; }
    if (solid_px(r, t)) { c = cell_of(r, t); return c + 1; }
    if (solid_px(l, b)) { c = cell_of(l, b); return c + 1; }
    if (solid_px(r, b)) { c = cell_of(r, b); return c + 1; }
    return 0;
}

static uint8_t kit_cell(void) { return cell_of(kx + 8, ky + 12); }

static uint8_t overlap(int16_t ax, int16_t ay, int16_t bx, int16_t by) {
    /* Kit hitbox vs enemy 16x16 box shrunk by 3 */
    int16_t kl = ax + 3, kr = ax + 12, kt = ay + 7, kb = ay + 15;
    int16_t el = bx + 3, er = bx + 12, et = by + 4, eb = by + 14;
    return kl <= er && kr >= el && kt <= eb && kb >= et;
}

/* ------------------------------------------------------------------ puzzle state */

static void update_gates(void) {
    uint8_t i, plates = 0, covered = 0, open;
    for (i = 0; i < 80; i++) {
        if (base[i] == (cur_act == ACT_CAVES ? MT_CAVES_PLATE : 255)) {
            plates++;
            if (cur[i] == MT_CAVES_BOULDERPLATE) covered++;
        }
    }
    if (cur_act == ACT_WOODS) open = owl_beaten;
    else open = plates && plates == covered;
    for (i = 0; i < 80; i++) {
        if (cur_act == ACT_WOODS && base[i] == MT_WOODS_GATE) {
            if (open && cur[i] == MT_WOODS_GATE) { set_cell(i, MT_WOODS_GATEOPEN); sfx(SFX_GATE); }
        } else if (cur_act == ACT_CAVES && base[i] == MT_CAVES_GATE) {
            if (open && cur[i] == MT_CAVES_GATE) { set_cell(i, MT_CAVES_GATEOPEN); sfx(SFX_GATE); }
            else if (!open && cur[i] == MT_CAVES_GATEOPEN && i != kit_cell()) set_cell(i, MT_CAVES_GATE);
        }
    }
}

static void toggle_crystals(void) {
    uint8_t i, m;
    crystal ^= 1;
    for (i = 0; i < 80; i++) {
        m = cur[i];
        if (m == MT_CAVES_CRYSTAL_A) set_cell(i, MT_CAVES_CRYSTAL_B);
        else if (m == MT_CAVES_CRYSTAL_B) set_cell(i, MT_CAVES_CRYSTAL_A);
        else if (m == MT_CAVES_A_UP) set_cell(i, MT_CAVES_A_DOWN);
        else if (m == MT_CAVES_A_DOWN) set_cell(i, MT_CAVES_A_UP);
        else if (m == MT_CAVES_B_UP) set_cell(i, MT_CAVES_B_DOWN);
        else if (m == MT_CAVES_B_DOWN) set_cell(i, MT_CAVES_B_UP);
    }
    sfx(SFX_CRYSTAL);
}

static uint8_t neighbor(uint8_t i, uint8_t d) {
    uint8_t x = i % MAP_W, y = i / MAP_W;
    if (d == DIR_N) { if (y == 0) return 255; return i - MAP_W; }
    if (d == DIR_S) { if (y == MAP_H - 1) return 255; return i + MAP_W; }
    if (d == DIR_E) { if (x == MAP_W - 1) return 255; return i + 1; }
    if (x == 0) return 255;
    return i - 1;
}

static uint8_t block_for(uint8_t under) {
    if (cur_act == ACT_WOODS) return MT_WOODS_LOG;
    if (under == MT_CAVES_PLATE) return MT_CAVES_BOULDERPLATE;
    if (under == MT_CAVES_ICE) return MT_CAVES_BOULDERICE;
    return MT_CAVES_BOULDER;
}

static uint8_t try_push(uint8_t i, uint8_t d) {
    uint8_t j = neighbor(i, d), k, f;
    if (j == 255) return 0;
    f = f_at(j);
    if (f & F_WATER) {
        if (cur_act != ACT_WOODS) return 0;
        base[j] = MT_WOODS_BRIDGE;
        set_cell(j, MT_WOODS_BRIDGE);
        set_cell(i, base[i]);
        sfx(SFX_BRIDGE);
        return 1;
    }
    if (f & F_SOLID) return 0;
    set_cell(i, base[i]);
    while (base[j] == MT_CAVES_ICE && cur_act == ACT_CAVES) {
        k = neighbor(j, d);
        if (k == 255 || (f_at(k) & (F_SOLID | F_WATER))) break;
        j = k;
    }
    set_cell(j, block_for(base[j]));
    sfx(SFX_PUSH);
    update_gates();
    return 1;
}

/* ------------------------------------------------------------------ enemies */

static void spawn(uint8_t type, uint8_t cx, uint8_t cy, uint8_t param) {
    uint8_t i;
    Enemy *e;
    for (i = 0; i < MAXE; i++) if (!en[i].type) break;
    if (i == MAXE) return;
    e = &en[i];
    memset(e, 0, sizeof(Enemy));
    e->type = type;
    e->x = cx << 4;
    e->y = cy << 4;
    e->hp = 1;
    e->dx = 1;
    if (type == E_WASP_H) { e->a = e->x; e->b = e->x + ((int16_t)param << 4); }
    if (type == E_WASP_V) { e->a = e->y; e->b = e->y + ((int16_t)param << 4); e->dy = 1; e->dx = 0; }
    if (type == E_BOAR_V) { e->dx = 0; e->dy = 1; }
    if (type == E_BAT) e->state = ES_SLEEP;
    if (type == E_OWL) { e->state = ES_HOVER; e->t = 0; e->hp = 3; e->y = 8; }
    if (type == E_CURSOR) { e->state = ES_HOVER; e->hp = param; e->dx = cx; e->dy = cy; e->frame = SPR_POINTER; }
}

static uint8_t poof_spr = SPR_POOF;

static void poof(int16_t x, int16_t y) {
    poof_x = x; poof_y = y; poof_t = 20; poof_spr = SPR_POOF;
}

/* ------------------------------------------------------------------ stray cursors */

static char cmsg[] = "GOT IT! 0 OF 6 STRAY CURSORS.";

static void catch_cursor(Enemy *e) {
    uint8_t n;
    cursors |= 1 << e->hp;
    save_cursors();
    e->type = E_NONE;
    hide16(2 + (uint8_t)(e - en) * 2);
    poof_x = e->x; poof_y = e->y; poof_t = 0; poof_spr = SPR_SPARK;
    sfx(SFX_WIN);
    n = cursor_count();
    pounce_t = 0;
    /* a beat of sparkle before the dialog */
    spr16(0, (uint8_t)kx, (uint8_t)ky, SPR_KIT_HAPPY, SPAL_KIT_SIT | (flip ? S_FLIPX : 0));
    for (poof_t = 0; poof_t < 24; poof_t++) {
        spr16(14, (uint8_t)poof_x, (uint8_t)poof_y - (poof_t >> 2), SPR_SPARK, SPAL_SPARK);
        frame();
    }
    hide16(14);
    poof_t = 0;
    if (n == 1)
        say("A STRAY CURSOR! TETRA MUST HAVE BEEN WIGGLING THE MOUSE, LOOKING FOR KIT.\f"
            "IT FELL ALL THE WAY DOWN HERE. KIT TUCKS IT INTO HIS FUR.\f"
            "THERE ARE 6 OUT THERE. THEY SKITTER OFF IF KIT WALKS UP, SO POUNCE!");
    else if (n == CURSOR_TOTAL)
        say("THAT'S ALL 6 STRAY CURSORS! KIT'S TAIL WILL NOT STOP SWISHING.");
    else {
        cmsg[8] = '0' + n;
        cmsg[13] = '0' + CURSOR_TOTAL;
        say(cmsg);
    }
}

/* hop to a free neighbouring cell, staying within one cell of home and away from Kit */
static void cursor_flee(Enemy *e) {
    uint8_t d, c, best = 255, cx = (uint8_t)(e->x >> 4), cy = (uint8_t)(e->y >> 4);
    int16_t bd, dist, ox, oy;
    int8_t hx, hy;
    ox = kx - e->x; if (ox < 0) ox = -ox;
    oy = ky - e->y; if (oy < 0) oy = -oy;
    bd = ox + oy;
    for (d = 0; d < 4; d++) {
        if ((d == DIR_W && cx == 0) || (d == DIR_E && cx == MAP_W - 1) ||
            (d == DIR_N && cy == 0) || (d == DIR_S && cy == MAP_H - 1)) continue;
        c = (cy + ddy[d]) * MAP_W + cx + ddx[d];
        if (f_at(c) & (F_SOLID | F_WATER | F_ICE | F_PUSH | F_PICKUP | F_EXIT | F_POUNCE)) continue;
        hx = (int8_t)(cx + ddx[d]) - e->dx; if (hx < 0) hx = -hx;
        hy = (int8_t)(cy + ddy[d]) - e->dy; if (hy < 0) hy = -hy;
        if (hx + hy > 1) continue;
        ox = kx - (((int16_t)c % MAP_W) << 4); if (ox < 0) ox = -ox;
        oy = ky - (((int16_t)c / MAP_W) << 4); if (oy < 0) oy = -oy;
        dist = ox + oy;
        if (dist > bd) { bd = dist; best = c; }
    }
    if (best == 255) return;
    e->a = (best % MAP_W) << 4;
    e->b = (best / MAP_W) << 4;
    e->state = ES_SWOOP;
    e->t = 0;
    sfx(SFX_BLIP);
}

static uint8_t enemy_blocked(int16_t x, int16_t y) {
    return box_hit(x, y) != 0 || x < 0 || x > 144 || y < 0 || y > 112;
}

static void catch_cursor(Enemy *e);

static void hit_enemy(Enemy *e) {
    if (e->type == E_CURSOR) { catch_cursor(e); return; }
    if (e->type == E_OWL) {
        if (e->state == ES_LANDED) {
            e->hp--;
            sfx(SFX_BONK);
            e->state = ES_DAZED;
            e->t = 50;
            if (!e->hp) {
                e->type = E_NONE;
                poof(e->x, e->y);
                owl_beaten = 1;
                music_play(SONG_WOODS);
                say("HOO... HOO. FINE! A FOX THAT POUNCES LIKE THAT HAS EARNED THE CAVE.\fTHE GATE CREAKS OPEN.");
                update_gates();
            }
        }
        return;
    }
    if (e->type == E_BOAR_H || e->type == E_BOAR_V) {
        if (e->state != ES_STUN) {
            /* bounce off a wide-awake boar */
            pounce_t = 0;
            kb_t = 8; kb_dx = -ddx[face] * 2; kb_dy = -ddy[face] * 2;
            sfx(SFX_BONK);
            return;
        }
    }
    sfx(SFX_BONK);
    poof(e->x, e->y);
    e->type = E_NONE;
}

static void hurt_kit(int16_t ex, int16_t ey) {
    if (invuln || pounce_t) return;
    sfx(SFX_HURT);
    if (hearts) hearts--;
    invuln = 70;
    kb_t = 10;
    kb_dx = (kx + 8 > ex + 8) ? 2 : -2;
    kb_dy = (ky + 8 > ey + 8) ? 2 : -2;
    if (hud_draw) hud_draw();
}

static void update_enemy(Enemy *e) {
    int16_t tx, ty;
    e->t++;
    switch (e->type) {
    case E_WASP_H:
        if (fc & 1) {
            e->x += e->dx;
            if (e->x <= e->a) e->dx = 1;
            if (e->x >= e->b) e->dx = -1;
        }
        e->flip = e->dx < 0;
        e->frame = (e->t >> 2) & 1 ? SPR_WASP_A : SPR_WASP_B;
        break;
    case E_WASP_V:
        if (fc & 1) {
            e->y += e->dy;
            if (e->y <= e->a) e->dy = 1;
            if (e->y >= e->b) e->dy = -1;
        }
        e->frame = (e->t >> 2) & 1 ? SPR_WASP_A : SPR_WASP_B;
        break;
    case E_BOAR_H:
    case E_BOAR_V:
        if (e->state == ES_STUN) {
            if (e->t > 120) { e->state = ES_PATROL; e->t = 0; }
            e->frame = SPR_BOAR_A;
            break;
        }
        if (e->state == ES_PATROL) {
            /* line of sight: same row band (H) or column band (V) */
            if (e->type == E_BOAR_H && ky + 12 > e->y + 2 && ky + 12 < e->y + 16) {
                e->dx = (kx > e->x) ? 1 : -1;
                e->state = ES_CHARGE; e->t = 0;
                sfx(SFX_BONK);
            } else if (e->type == E_BOAR_V && kx + 8 > e->x + 1 && kx + 8 < e->x + 15) {
                e->dy = (ky > e->y) ? 1 : -1;
                e->state = ES_CHARGE; e->t = 0;
                sfx(SFX_BONK);
            } else if (fc & 1) {
                tx = e->x + e->dx; ty = e->y + e->dy;
                if (enemy_blocked(tx, ty)) { e->dx = -e->dx; e->dy = -e->dy; }
                else { e->x = tx; e->y = ty; }
            }
            e->frame = (e->t >> 3) & 1 ? SPR_BOAR_A : SPR_BOAR_B;
        } else if (e->state == ES_CHARGE) {
            uint8_t s;
            if (e->t < 16) { e->frame = (e->t >> 1) & 1 ? SPR_BOAR_A : SPR_BOAR_B; break; } /* paw the ground */
            for (s = 0; s < 3; s++) {
                tx = e->x + e->dx; ty = e->y + e->dy;
                if (enemy_blocked(tx, ty)) { e->state = ES_STUN; e->t = 0; sfx(SFX_BONK); break; }
                e->x = tx; e->y = ty;
            }
            e->frame = (e->t >> 1) & 1 ? SPR_BOAR_A : SPR_BOAR_B;
        }
        if (e->dx) e->flip = e->dx < 0;
        break;
    case E_BAT:
        if (e->state == ES_SLEEP) {
            tx = kx - e->x; ty = ky - e->y;
            if (tx < 0) tx = -tx;
            if (ty < 0) ty = -ty;
            if (tx + ty < 56) e->state = ES_CHASE;
            e->frame = SPR_BAT_B;
            break;
        }
        if ((fc % 3) != 0) {
            if (fc & 1) { if (kx > e->x) e->x++; else if (kx < e->x) e->x--; }
            else { if (ky + 4 > e->y) e->y++; else if (ky + 4 < e->y) e->y--; }
        }
        e->frame = (e->t >> 3) & 1 ? SPR_BAT_A : SPR_BAT_B;
        break;
    case E_OWL:
        switch (e->state) {
        case ES_HOVER:
            if (kx > e->x + 1) e->x++;
            else if (kx < e->x - 1) e->x--;
            e->y = 8 + ((e->t >> 4) & 1);
            e->frame = SPR_OWL_FLY;
            if (e->t > (e->hp == 1 ? 50 : 90)) { e->state = ES_AIM; e->t = 0; }
            break;
        case ES_AIM:
            e->frame = (e->t & 4) ? SPR_OWL_FLY : SPR_OWL_SIT;
            if (e->t > 24) { e->state = ES_SWOOP; e->t = 0; e->a = kx; e->b = ky; sfx(SFX_POUNCE); }
            break;
        case ES_SWOOP: {
            uint8_t s, sp = e->hp == 1 ? 4 : 3;
            for (s = 0; s < sp; s++) {
                if (e->x < e->a) e->x++; else if (e->x > e->a) e->x--;
                if (e->y < e->b) e->y++; else if (e->y > e->b) e->y--;
            }
            e->frame = SPR_OWL_FLY;
            if ((e->x == e->a && e->y == e->b) || e->t > 90) { e->state = ES_LANDED; e->t = 0; sfx(SFX_BONK); }
            break;
        }
        case ES_LANDED:
            e->frame = SPR_OWL_SIT;
            if (e->t > 75) { e->state = ES_RISE; e->t = 0; }
            break;
        case ES_DAZED:
            e->frame = SPR_OWL_DAZED;
            if (e->t > 60) { e->state = ES_RISE; e->t = 0; }
            break;
        case ES_RISE:
            e->frame = SPR_OWL_FLY;
            if (e->y > 8) e->y -= 2;
            else { e->state = ES_HOVER; e->t = 0; }
            break;
        }
        break;
    case E_CURSOR:
        if (e->state == ES_SWOOP) {
            /* skitter to the chosen cell, 2px a frame */
            if (e->x < e->a) e->x += 2; else if (e->x > e->a) e->x -= 2;
            if (e->y < e->b) e->y += 2; else if (e->y > e->b) e->y -= 2;
            if (e->x == e->a && e->y == e->b) { e->state = ES_LANDED; e->t = 0; }
        } else if (e->state == ES_LANDED) {
            /* catching its breath: this is the moment to pounce */
            if (e->t > 45) { e->state = ES_HOVER; e->t = 0; }
        } else if (!pounce_t) {
            tx = kx - e->x; ty = ky - e->y;
            if (tx < 0) tx = -tx;
            if (ty < 0) ty = -ty;
            if (tx + ty < 22) cursor_flee(e);
        }
        break;
    }

    if (pounce_t && overlap(kx, ky, e->x, e->y)) {
        hit_enemy(e);
        return;
    }
    if (e->type && overlap(kx, ky, e->x, e->y)) {
        uint8_t harmless = (e->type == E_CURSOR) || (e->state == ES_STUN) || (e->state == ES_SLEEP) ||
                           (e->type == E_OWL && e->state != ES_SWOOP);
        if (!harmless) hurt_kit(e->x, e->y);
    }
}

/* ------------------------------------------------------------------ room setup */

static void hud(void) {
    uint8_t i, t;
    win_clear(0, 2);
    for (i = 0; i < MAX_HEARTS; i++) {
        t = i < hearts ? UI_HEART : UI_HEART_EMPTY;
        set_win_tiles(1 + i, 0, 1, 1, &t);
    }
    win_print(5, 0, rooms[room_i].name);
    if (rooms[room_i].sign) win_print(1, 1, "B: READ SIGN");
    else if (cur_act == ACT_CAVES) win_print(1, 1, "SELECT: RESET ROOM");
}

static void load_room(uint8_t ri) {
    const Room *r = &rooms[ri];
    uint8_t i, m, f, b;
    room_i = ri;
    crystal = 0;
    flags = cur_act == ACT_WOODS ? woods_flags : caves_flags;
    for (i = 0; i < 80; i++) {
        m = r->map[i];
        f = flags[m];
        /* one store per array: SDCC 4.6.0 (GBDK 4.6.0) miscompiled the old
           "base[i] = m; if (...) base[i] = mt_floor();" into a write to the stack */
        b = m;
        if (f & (F_PUSH | F_PICKUP | F_POUNCE)) b = mt_floor();
        if ((f & F_PUSH) && m == MT_CAVES_BOULDERICE && cur_act == ACT_CAVES) b = MT_CAVES_ICE;
        cur[i] = m;
        base[i] = b;
    }
    for (i = 0; i < 80; i++) {
        if (cur_act == ACT_CAVES && (cur[i] == MT_CAVES_CRYSTAL_A || cur[i] == MT_CAVES_CRYSTAL_B)) base[i] = cur[i];
    }
    memset(en, 0, sizeof(en));
    for (i = 0; r->objs[i] != 255; i += 4) {
        if (r->objs[i] == E_OWL && owl_beaten) continue;
        if (r->objs[i] == E_CURSOR && (cursors & (1 << r->objs[i + 3]))) continue;
        spawn(r->objs[i], r->objs[i + 1], r->objs[i + 2], r->objs[i + 3]);
    }
    hide_all_sprites();
    draw_map(cur);
    update_gates();
    poof_t = 0;
    pounce_t = 0; slide = 0; kb_t = 0; push_t = 0;
    entry_x = kx; entry_y = ky;
    hud();
}

static void show_intro(void) {
    const Room *r = &rooms[room_i];
    uint8_t bit = 1 << (room_i & 7), *seen = &intro_seen[room_i >> 3];
    if (r->intro && !(*seen & bit)) {
        *seen |= bit;
        say(r->intro);
    }
}

static void enter_room(uint8_t ri) {
    fade_out();
    load_room(ri);
    if (rooms[ri].objs[0] == E_OWL && !owl_beaten) music_play(SONG_BOSS);
    fade_in();
    show_intro();
}

/* ------------------------------------------------------------------ kit */

static uint8_t step_kit(int8_t dx, int8_t dy) {
    int16_t nx = kx + dx, ny = ky + dy;
    uint8_t hit;
    /* already overlapping something (e.g. a block rose under Kit): let Kit walk out */
    if (box_hit(kx, ky)) { kx = nx; ky = ny; return 1; }
    hit = box_hit(nx, ny);
    if (hit) return hit + 1; /* cell + 2 */
    kx = nx; ky = ny;
    return 1;
}

/* step; if blocked only by a corner that isn't on Kit's center line, nudge around it */
static uint8_t try_move(int8_t dx, int8_t dy) {
    uint8_t r = step_kit(dx, dy), a, b, crow, ccol;
    int16_t n;
    if (r <= 1) return r;
    crow = (uint8_t)((ky + 12) >> 4);
    ccol = (uint8_t)((kx + 8) >> 4);
    if (dx) {
        n = dx > 0 ? kx + dx + 12 : kx + dx + 3;
        a = solid_px(n, ky + 9);
        b = solid_px(n, ky + 15);
        if (a && !b && ((ky + 9) >> 4) != crow) step_kit(0, 1);
        else if (!a && b && ((ky + 15) >> 4) != crow) step_kit(0, -1);
    } else {
        n = dy > 0 ? ky + dy + 15 : ky + dy + 9;
        a = solid_px(kx + 3, n);
        b = solid_px(kx + 12, n);
        if (a && !b && ((kx + 3) >> 4) != ccol) step_kit(1, 0);
        else if (!a && b && ((kx + 12) >> 4) != ccol) step_kit(-1, 0);
    }
    return r;
}

/* the cell Kit is pressing into, on Kit's center line */
static uint8_t front_cell(int8_t dx, int8_t dy) {
    if (dx > 0) return cell_of(kx + 13, ky + 12);
    if (dx < 0) return cell_of(kx + 2, ky + 12);
    if (dy > 0) return cell_of(kx + 8, ky + 16);
    return cell_of(kx + 8, ky + 8);
}

static void snap_cell(void) {
    kx = (int16_t)(((kx + 8) >> 4) << 4);
    ky = (int16_t)(((ky + 12) >> 4) << 4);
}

static void do_pounce_step(void) {
    uint8_t r = step_kit(ddx[face] * 2, ddy[face] * 2);
    if (r > 1) {
        uint8_t c = r - 2;
        if (f_at(c) & F_POUNCE) {
            if (cur_act == ACT_CAVES && (cur[c] == MT_CAVES_CRYSTAL_A || cur[c] == MT_CAVES_CRYSTAL_B)) {
                toggle_crystals();
            } else {
                set_cell(c, base[c]);
                sfx(SFX_BONK);
                poof(c % MAP_W << 4, c / MAP_W << 4);
            }
        }
        pounce_t = 0;
    }
}

static uint8_t edge_exit(void) {
    const Room *r = &rooms[room_i];
    int16_t cx = kx + 8, cy = ky + 12;
    uint8_t d = 255, nr;
    if (cx < 0) d = DIR_W;
    else if (cx >= 160) d = DIR_E;
    else if (cy < 4) d = DIR_N;
    else if (cy >= 128) d = DIR_S;
    if (d == 255) return 0;
    nr = r->exits[d];
    if (!slide && !pounce_t && !(keys & (d == DIR_W ? J_LEFT : d == DIR_E ? J_RIGHT : d == DIR_N ? J_UP : J_DOWN))) nr = 255;
    if (nr == 255) {
        /* no room that way: push Kit back */
        if (d == DIR_W) kx = -7;
        if (d == DIR_E) kx = 151;
        if (d == DIR_N) ky = -8;
        if (d == DIR_S) ky = 115;
        return 0;
    }
    if (d == DIR_W) kx = 144 - 2;
    if (d == DIR_E) kx = 2;
    if (d == DIR_N) ky = 112 - 2;
    if (d == DIR_S) ky = -6;
    enter_room(nr);
    return 1;
}

static void kit_dead(void) {
    hide16(0);
    say("OOF! KIT CURLS UP FOR A QUICK NAP...");
    hearts = MAX_HEARTS;
    kx = entry_x; ky = entry_y;
    enter_room(room_i);
}

static void read_sign(void) {
    const Room *r = &rooms[room_i];
    uint8_t c = cell_of(kx + 8 + ddx[face] * 12, ky + 12 + ddy[face] * 10);
    if (c != 255 && r->sign && cur[c] == MT_WOODS_SIGN && cur_act == ACT_WOODS) say(r->sign);
}

static void update_kit(void) {
    int8_t dx = 0, dy = 0;
    uint8_t c, steps, s, r;

    if (invuln) invuln--;
    if (pounce_cd) pounce_cd--;

    if (kb_t) {
        kb_t--;
        step_kit(kb_dx, 0);
        step_kit(0, kb_dy);
        return;
    }
    if (pounce_t) {
        pounce_t--;
        do_pounce_step();
        if (pounce_t) do_pounce_step();
        if (!pounce_t) pounce_cd = 10;
        return;
    }
    if (slide) {
        for (s = 0; s < 3; s++) {
            r = step_kit(ddx[slide_dir], ddy[slide_dir]);
            if (r > 1) { slide = 0; snap_cell(); break; }
            c = kit_cell();
            if (c != 255 && !(f_at(c) & F_ICE) && ((kx & 15) == 0) && (((ky + 0) & 15) == 0)) { slide = 0; break; }
            if (c == 255) { slide = 0; break; }
        }
        moving = 1;
        return;
    }

    if (keys & J_LEFT) { dx = -1; face = DIR_W; flip = 1; }
    else if (keys & J_RIGHT) { dx = 1; face = DIR_E; flip = 0; }
    if (keys & J_UP) { dy = -1; if (!dx) face = DIR_N; }
    else if (keys & J_DOWN) { dy = 1; if (!dx) face = DIR_S; }

    if (pressed & J_A && !pounce_cd) {
        pounce_t = 9;
        sfx(SFX_POUNCE);
        return;
    }
    if (pressed & J_B) { read_sign(); return; }

    if (!(dx || dy)) ice_lock = 0;
    c = kit_cell();
    if (c != 255 && (f_at(c) & F_ICE) && (dx || dy)) {
        /* on ice: push an adjacent block, or start sliding */
        uint8_t n, d = dx > 0 ? DIR_E : dx < 0 ? DIR_W : dy > 0 ? DIR_S : DIR_N;
        snap_cell();
        face = d;
        n = neighbor(kit_cell(), d);
        if (ice_lock) return; /* just pushed: wait for the d-pad to be released */
        if (n != 255 && (f_at(n) & F_PUSH)) {
            if (push_cell != n) { push_cell = n; push_t = 0; }
            if (++push_t > 20) { push_t = 0; if (try_push(n, d)) ice_lock = 1; }
            return;
        }
        if (n != 255 && (f_at(n) & F_SOLID)) return;
        push_t = 0;
        slide_dir = d;
        slide = 1;
        return;
    }

    moving = dx || dy;
    steps = (fc & 1) ? 2 : 1;
    for (s = 0; s < steps; s++) {
        if (dx) {
            r = try_move(dx, 0);
            if (r > 1 && !dy) {
                c = front_cell(dx, 0);
                if (c != 255 && (f_at(c) & F_PUSH)) {
                    if (push_cell != c) { push_cell = c; push_t = 0; }
                    if (++push_t > 20) { push_t = 0; try_push(c, face); }
                } else push_t = 0;
            } else if (r > 1 && dy == 0) push_t = 0;
            else if (r > 1) { /* corner-slide around obstacles */ }
        }
        if (dy) {
            r = try_move(0, dy);
            if (r > 1 && !dx) {
                c = front_cell(0, dy);
                if (c != 255 && (f_at(c) & F_PUSH)) {
                    if (push_cell != c) { push_cell = c; push_t = 0; }
                    if (++push_t > 20) { push_t = 0; try_push(c, face); }
                } else push_t = 0;
            }
        }
    }
    if (!moving) push_t = 0;

    /* stepped onto ice: start sliding in the direction of travel */
    c = kit_cell();
    if (c != 255 && (f_at(c) & F_ICE) && moving) {
        slide_dir = face;
        if (slide_dir == DIR_E || slide_dir == DIR_W) ky = (int16_t)(((ky + 12) >> 4) << 4);
        else kx = (int16_t)(((kx + 8) >> 4) << 4);
        slide = 1;
    }
}

static uint8_t check_tile(void) {
    uint8_t c = kit_cell();
    if (c == 255) return 0;
    if (f_at(c) & F_PICKUP) {
        set_cell(c, base[c]);
        if (hearts < MAX_HEARTS) hearts++;
        sfx(SFX_PICKUP);
        hud();
    }
    if (f_at(c) & F_EXIT) {
        const Room *r = &rooms[room_i];
        if (r->next != 255) {
            kx = (int16_t)r->sx; /* placeholder, overwritten below */
            kx = rooms[r->next].sx << 4;
            ky = rooms[r->next].sy << 4;
            sfx(SFX_GATE);
            enter_room(r->next);
            return 0;
        }
        sfx(SFX_WIN);
        return 1;
    }
    return 0;
}

static void draw_all(void) {
    uint8_t i, tile, prop;
    Enemy *e;
    /* Kit */
    if (invuln && (invuln & 4)) hide16(0);
    else {
        if (pounce_t) tile = SPR_KIT_POUNCE;
        else if (invuln > 50) tile = SPR_KIT_HURT;
        else if (moving) tile = (anim & 8) ? SPR_KIT_WALK : SPR_KIT_SIT;
        else tile = SPR_KIT_SIT;
        spr16(0, (uint8_t)kx, (uint8_t)ky, tile, SPAL_KIT_SIT | (flip ? S_FLIPX : 0));
    }
    for (i = 0; i < MAXE; i++) {
        e = &en[i];
        if (!e->type) { hide16(2 + i * 2); continue; }
        if (e->type == E_CURSOR) {
            /* bob while idle, wiggle while skittering */
            spr16(2 + i * 2, (uint8_t)e->x + (e->state == ES_SWOOP ? (fc & 2) : 0),
                  (uint8_t)e->y - ((e->t >> 4) & 1), SPR_POINTER, SPAL_POINTER);
            continue;
        }
        prop = (e->type == E_WASP_H || e->type == E_WASP_V) ? SPAL_WASP_A :
               (e->type == E_BAT) ? SPAL_BAT_A : SPAL_BOAR_A;
        if (e->flip) prop |= S_FLIPX;
        if (e->state == ES_STUN && (e->t & 8)) prop &= ~S_FLIPX;
        spr16(2 + i * 2, (uint8_t)e->x, (uint8_t)e->y, e->frame, prop);
    }
    if (poof_t) {
        poof_t--;
        spr16(14, (uint8_t)poof_x, (uint8_t)poof_y, poof_spr, SPAL_POOF);
    } else hide16(14);
}

static void reset_room(void) {
    sfx(SFX_BLIP);
    kx = entry_x; ky = entry_y;
    enter_room(room_i);
}

static char pmsg[] = "PAUSED. STRAY CURSORS: 0/6\fA: POUNCE (BREAKS CRACKED ROCK, STUNS FOES)\nB: READ SIGNS\nSELECT: RESET THIS ROOM";

static void pause_menu(void) {
    pmsg[23] = '0' + cursor_count();
    pmsg[25] = '0' + CURSOR_TOTAL;
    say(pmsg);
}

void draw_title_bg(void) BANKED {
    draw_map(rooms[0].map);
}

uint8_t play_act(uint8_t act) BANKED {
    uint8_t i;
    load_act(act);
    hud_draw = hud;
    done_act = 0;
    hearts = MAX_HEARTS;
    if (act == ACT_WOODS) { room_i = START_WOODS_ROOM; kx = START_WOODS_X << 4; ky = START_WOODS_Y << 4; }
    else { room_i = START_CAVES_ROOM; kx = START_CAVES_X << 4; ky = START_CAVES_Y << 4; }
    face = DIR_E; flip = 0;
    music_play(act == ACT_WOODS ? SONG_WOODS : SONG_CAVES);
    apply_palettes(4);
    hud_show();
    enter_room(room_i);
    for (;;) {
        frame();
        read_keys();
        fc++;
        anim++;
        if (pressed & J_START) { pause_menu(); continue; }
        if (pressed & J_SELECT) { reset_room(); continue; }
        update_kit();
        if (edge_exit()) continue;
        for (i = 0; i < MAXE; i++) if (en[i].type) update_enemy(&en[i]);
        if (!hearts) { kit_dead(); continue; }
        if (check_tile()) return 1;
        draw_all();
    }
}
