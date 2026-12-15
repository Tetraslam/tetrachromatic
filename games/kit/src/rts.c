#pragma bank 3
#include <string.h>
#include "game.h"
#include "gfx.h"
#include "rooms.h"

extern void (*hud_draw)(void);

#define U_NONE 0
#define U_KIT 1
#define U_SQ 2
#define U_BADGER 3
#define U_WOLF 4

#define T_IDLE 0
#define T_MOVE 1
#define T_GATHER 2
#define T_HAUL 3
#define T_BUILD 4
#define T_FIGHT 5
#define T_HUNT 6

#define MAXU 14
#define MAXWOLF 6

typedef struct {
    uint8_t type, task, tcell, state, t, hp, carry, acc, flip, ko, target, ver;
    uint8_t refund, post;
    uint8_t cx, cy, nx, ny;
    int16_t x, y;
    uint8_t dist[80];
} Unit;

Unit u[MAXU];
static uint8_t cur[80], wood_at[80], bhp[80], regrow[80];
static uint8_t wolf_dist[80], wolf_ver;
static uint8_t map_ver;
static uint8_t q[80];
static uint8_t cxo[80], cyo[80];
static const uint8_t *mflags;
static const Mission *ms;
uint8_t wood, den_hp;
uint8_t sel, ccx, ccy;
uint8_t won, lost, tries;
static uint8_t den_cell, rep, fc;
static uint16_t frames_left, elapsed;
static uint8_t wave_i, pending, spawn_t, spawn_row;
static const char *msg;
static uint8_t msg_t;

static const char *const unit_names[] = {"", "KIT", "SQUIRREL", "BADGER", "WOLF"};
static const char *const task_names[] = {"IDLE", "WALKING", "CHOPPING", "HAULING", "BUILDING", "FIGHTING", ""};

static uint8_t passable(uint8_t i, uint8_t wolf) {
    uint8_t f = mflags[cur[i]];
    if (!(f & F_SOLID)) return 1;
    if (wolf && cur[i] == MT_MOUNTAINS_BARRICADE) return 1;
    return 0;
}

static void bfs(uint8_t *dist, uint8_t src, uint8_t wolf) {
    uint8_t h = 0, t = 0, i, x, d, n;
    memset(dist, 255, 80);
    dist[src] = 0;
    q[t++] = src;
    while (h != t) {
        i = q[h++];
        x = cxo[i];
        d = dist[i] + 1;
        n = i - MAP_W; if (i >= MAP_W && dist[n] == 255 && passable(n, wolf)) { dist[n] = d; q[t++] = n; }
        n = i + MAP_W; if (i < 70 && dist[n] == 255 && passable(n, wolf)) { dist[n] = d; q[t++] = n; }
        n = i - 1; if (x > 0 && dist[n] == 255 && passable(n, wolf)) { dist[n] = d; q[t++] = n; }
        n = i + 1; if (x < MAP_W - 1 && dist[n] == 255 && passable(n, wolf)) { dist[n] = d; q[t++] = n; }
    }
}

static void set_cell(uint8_t i, uint8_t mt) {
    cur[i] = mt;
    draw_mt(cxo[i], cyo[i], mt);
    map_ver++;
}

static void say_hud(const char *s) {
    msg = s;
    msg_t = 120;
    if (hud_draw) hud_draw();
}

static uint8_t adjacent(uint8_t a, uint8_t b) {
    int8_t dx = (int8_t)cxo[a] - (int8_t)cxo[b];
    int8_t dy = (int8_t)cyo[a] - (int8_t)cyo[b];
    if (dx < 0) dx = -dx;
    if (dy < 0) dy = -dy;
    return dx + dy == 1;
}

static uint8_t ucell(Unit *p) { return p->cy * MAP_W + p->cx; }

/* ---------------------------------------------------------------- hud */

static void hud(void) {
    uint8_t t;
    win_clear(0, 2);
    t = UI_WOOD; set_win_tiles(0, 0, 1, 1, &t);
    print_num(1, 0, wood, 1);
    if (ms->timer) {
        t = UI_DEN; set_win_tiles(4, 0, 1, 1, &t);
        print_num(5, 0, den_hp, 1);
        t = UI_CLOCK; set_win_tiles(8, 0, 1, 1, &t);
        print_num(9, 0, (uint8_t)(frames_left / 3600), 1);
        win_print(11, 0, ":");
        print_num(12, 0, (uint8_t)((frames_left / 60) % 60), 1);
        if ((frames_left / 60) % 60 < 10) win_print(12, 0, "0");
    } else {
        win_print(4, 0, "GOAL: THE FLAG");
    }
    if (msg_t) win_print(0, 1, msg);
    else if (sel != 255 && u[sel].type) {
        win_print(0, 1, unit_names[u[sel].type]);
        win_print(9, 1, u[sel].ko ? "RESTING" : task_names[u[sel].task]);
    } else win_print(0, 1, "SELECT: NEXT FRIEND");
}

/* ---------------------------------------------------------------- units */

static void place(Unit *p, uint8_t type, uint8_t cx, uint8_t cy) {
    memset(p, 0, sizeof(Unit));
    p->type = type;
    p->cx = p->nx = cx;
    p->cy = p->ny = cy;
    p->x = cx << 4;
    p->y = cy << 4;
    p->hp = type == U_KIT ? 4 : type == U_SQ ? 2 : type == U_BADGER ? 8 : 3;
    p->ver = 255;
    p->target = 255;
    p->post = 255;
}

static uint8_t speed(uint8_t type) {
    return type == U_KIT ? 6 : type == U_SQ ? 5 : 4;
}

static void order(Unit *p, uint8_t task, uint8_t cell) {
    if (p->refund) { wood += p->refund; p->refund = 0; if (hud_draw) hud_draw(); }
    p->task = task;
    p->tcell = cell;
    p->ver = 255; /* force path refresh */
    p->t = 0;
    p->state = 0;
}

static uint8_t nearest_pine(Unit *p) {
    uint8_t i, best = 255, bd = 255;
    int8_t dx, dy;
    for (i = 0; i < 80; i++) {
        if (cur[i] == MT_MOUNTAINS_PINE && wood_at[i]) {
            dx = (int8_t)cxo[i] - (int8_t)p->cx; if (dx < 0) dx = -dx;
            dy = (int8_t)cyo[i] - (int8_t)p->cy; if (dy < 0) dy = -dy;
            if ((uint8_t)(dx + dy) < bd) { bd = dx + dy; best = i; }
        }
    }
    return best;
}

/* choose the next cell toward p->tcell using p->dist; returns 1 if a step was chosen */
static uint8_t next_step(Unit *p, uint8_t *dist, uint8_t wolf) {
    uint8_t i = ucell(p), best = 255, bd, n, x = p->cx;
    bd = dist[i];
    if (bd == 255) {
        /* standing somewhere the map can't see (e.g. target solid): try any neighbour */
        bd = 254;
    }
    n = i - MAP_W; if (i >= MAP_W && dist[n] < bd && passable(n, wolf)) { bd = dist[n]; best = n; }
    n = i + MAP_W; if (i < 70 && dist[n] < bd && passable(n, wolf)) { bd = dist[n]; best = n; }
    n = i - 1; if (x > 0 && dist[n] < bd && passable(n, wolf)) { bd = dist[n]; best = n; }
    n = i + 1; if (x < MAP_W - 1 && dist[n] < bd && passable(n, wolf)) { bd = dist[n]; best = n; }
    if (best == 255) return 0;
    p->nx = cxo[best];
    p->ny = cyo[best];
    if (p->nx < p->cx) p->flip = 1;
    else if (p->nx > p->cx) p->flip = 0;
    return 1;
}

/* move toward (nx,ny); returns 1 when centered on a cell */
static uint8_t glide(Unit *p) {
    int16_t tx = p->nx << 4, ty = p->ny << 4;
    p->acc += speed(p->type);
    while (p->acc >= 4) {
        p->acc -= 4;
        if (p->x < tx) p->x++; else if (p->x > tx) p->x--;
        else if (p->y < ty) p->y++; else if (p->y > ty) p->y--;
    }
    if (p->x == tx && p->y == ty) {
        p->cx = p->nx;
        p->cy = p->ny;
        return 1;
    }
    return 0;
}

static Unit *wolf_at(uint8_t cell) {
    uint8_t i;
    for (i = 0; i < MAXU; i++)
        if (u[i].type == U_WOLF && ucell(&u[i]) == cell) return &u[i];
    return 0;
}

static void ko(Unit *p) {
    if (p->type == U_WOLF) {
        p->type = U_NONE;
        sfx(SFX_BONK);
        return;
    }
    p->ko = 1;
    p->t = 0;
    if (p->refund) { wood += p->refund; p->refund = 0; }
    p->task = T_IDLE;
    p->carry = 0;
    sfx(SFX_HURT);
    say_hud("A FRIEND IS HURT!");
}

static void friend_think(Unit *p, uint8_t idx) {
    uint8_t c, i;
    Unit *w;
    if (p->ko) {
        if (p->t < 240) p->t++;
        else if ((fc & 15) == 0) {
            /* come back out of the den on a side with no wolves */
            static const int8_t off[4] = {1, -MAP_W, MAP_W, -1};
            uint8_t k, j, c2, ok;
            for (k = 0; k < 4; k++) {
                c2 = den_cell + off[k];
                if (!passable(c2, 0)) continue;
                ok = 1;
                for (j = 0; j < MAXU; j++)
                    if (u[j].type == U_WOLF && (ucell(&u[j]) == c2 || adjacent(ucell(&u[j]), c2))) ok = 0;
                if (!ok) continue;
                p->ko = 0;
                p->hp = p->type == U_KIT ? 4 : p->type == U_SQ ? 2 : 8;
                p->cx = p->nx = cxo[c2];
                p->cy = p->ny = cyo[c2];
                p->x = p->cx << 4; p->y = p->cy << 4;
                p->task = T_IDLE;
                break;
            }
        }
        return;
    }
    if (!glide(p)) return;
    c = ucell(p);

    /* fighters engage adjacent wolves on their own */
    if (p->type != U_SQ) {
        for (i = 0; i < MAXU; i++) {
            w = &u[i];
            if (w->type == U_WOLF && adjacent(c, ucell(w))) {
                if (++p->t >= (p->type == U_BADGER ? 30 : 45)) {
                    p->t = 0;
                    sfx(SFX_CHOP);
                    if (w->hp) w->hp--;
                    if (!w->hp) ko(w);
                }
                p->flip = w->cx < p->cx;
                return;
            }
        }
    }

    if (p->task == T_IDLE && p->type != U_SQ && ((fc + idx) & 15) == 0) {
        /* guard: chase wolves near us (badgers watch the whole den area), else return to post */
        uint8_t range = p->type == U_BADGER ? 4 : 3, found = 0;
        for (i = 0; i < MAXU; i++) {
            w = &u[i];
            if (w->type == U_WOLF && w->x < 160) {
                int8_t dx = (int8_t)w->cx - (int8_t)p->cx, dy = (int8_t)w->cy - (int8_t)p->cy;
                if (dx < 0) dx = -dx;
                if (dy < 0) dy = -dy;
                if (dx + dy <= range) { order(p, T_FIGHT, ucell(w)); p->target = i; found = 1; break; }
            }
        }
        if (!found && p->post != 255 && c != p->post) order(p, T_MOVE, p->post);
    }

    if (p->task == T_IDLE && p->state == 2 && (fc & 63) == 0) {
        /* a squirrel waiting for pines to regrow */
        uint8_t n = nearest_pine(p);
        if (n != 255) order(p, T_GATHER, n);
    }

    switch (p->task) {
    case T_IDLE:
        return;
    case T_FIGHT:
        w = (p->target < MAXU && u[p->target].type == U_WOLF) ? &u[p->target] : 0;
        if (!w) { p->task = T_IDLE; return; }
        if (p->tcell != ucell(w) && ((fc + idx) & 7) == 0) { p->tcell = ucell(w); p->ver = 255; }
        break;
    case T_GATHER:
        if (cur[p->tcell] != MT_MOUNTAINS_PINE || !wood_at[p->tcell]) {
            uint8_t n = nearest_pine(p);
            if (n == 255) { p->task = T_IDLE; p->state = 2; say_hud("NO MORE PINES!"); return; }
            order(p, T_GATHER, n);
        }
        if (adjacent(c, p->tcell)) {
            p->state = 1;
            if (++p->t >= (p->type == U_SQ ? 70 : 120)) {
                p->t = 0;
                sfx(SFX_CHOP);
                wood_at[p->tcell]--;
                p->carry = 1;
                if (!wood_at[p->tcell]) { set_cell(p->tcell, MT_MOUNTAINS_PINESTUMP); regrow[p->tcell] = 225; }
                order(p, T_HAUL, den_cell);
                p->target = p->tcell; /* remember the tree */
            }
            return;
        }
        break;
    case T_HAUL:
        if (adjacent(c, den_cell)) {
            uint8_t tree = p->target;
            if (wood < 99) wood++;
            p->carry = 0;
            sfx(SFX_PICKUP);
            if (hud_draw) hud_draw();
            if (tree < 80 && cur[tree] == MT_MOUNTAINS_PINE && wood_at[tree]) order(p, T_GATHER, tree);
            else { uint8_t n = nearest_pine(p); if (n != 255) order(p, T_GATHER, n); else { p->task = T_IDLE; p->state = 2; } }
            return;
        }
        break;
    case T_BUILD:
        if (cur[p->tcell] != MT_MOUNTAINS_SITE_BRIDGE && cur[p->tcell] != MT_MOUNTAINS_SITE_WALL) {
            order(p, T_IDLE, c); /* someone else finished it: refund */
            return;
        }
        if (adjacent(c, p->tcell) || (c == p->tcell && cur[c] == MT_MOUNTAINS_SITE_WALL)) {
            if (++p->t >= (p->type == U_BADGER ? 100 : 150)) {
                sfx(SFX_BUILD);
                p->refund = 0;
                if (cur[p->tcell] == MT_MOUNTAINS_SITE_BRIDGE) set_cell(p->tcell, MT_MOUNTAINS_BRIDGE);
                else { set_cell(p->tcell, MT_MOUNTAINS_BARRICADE); bhp[p->tcell] = 12; }
                p->task = T_IDLE;
                if (c == p->tcell) { /* step off the new barricade */
                    p->cx = p->nx = p->cx - 1; p->x = p->cx << 4;
                }
            }
            return;
        }
        break;
    case T_MOVE:
        if (c == p->tcell || (mflags[cur[p->tcell]] & F_SOLID && adjacent(c, p->tcell))) {
            p->task = T_IDLE;
            return;
        }
        break;
    }
    if (p->ver != map_ver) {
        bfs(p->dist, p->tcell, 0);
        p->ver = map_ver;
    }
    if (!next_step(p, p->dist, 0)) {
        if (p->task == T_MOVE || p->task == T_FIGHT) p->task = T_IDLE;
        else if (p->task == T_BUILD && c != p->tcell) { order(p, T_IDLE, c); say_hud("CAN'T REACH THAT!"); }
    }
}

static void wolf_think(Unit *p) {
    uint8_t c, i, n;
    Unit *f;
    if (!glide(p)) return;
    c = ucell(p);
    /* bite adjacent friends first */
    for (i = 0; i < MAXU; i++) {
        f = &u[i];
        if (f->type && f->type != U_WOLF && !f->ko && (adjacent(c, ucell(f)) || c == ucell(f))) {
            p->flip = f->cx < p->cx;
            if (++p->t >= 50) {
                p->t = 0;
                sfx(SFX_BONK);
                if (f->hp) f->hp--;
                if (!f->hp) ko(f);
            }
            return;
        }
    }
    if (adjacent(c, den_cell)) {
        p->flip = 1;
        if (++p->t >= 150) {
            p->t = 0;
            sfx(SFX_HURT);
            if (den_hp) den_hp--;
            if (hud_draw) hud_draw();
        }
        return;
    }
    if (wolf_ver != map_ver) {
        bfs(wolf_dist, den_cell, 1);
        wolf_ver = map_ver;
    }
    if (!next_step(p, wolf_dist, 1)) return;
    n = ucell(p) == 255 ? 0 : (uint8_t)(p->ny * MAP_W + p->nx);
    if (cur[n] == MT_MOUNTAINS_BARRICADE) {
        /* chew through */
        p->nx = p->cx; p->ny = p->cy;
        p->flip = 1;
        if (++p->t >= 60) {
            p->t = 0;
            sfx(SFX_CHOP);
            if (bhp[n]) bhp[n]--;
            if (!bhp[n]) set_cell(n, MT_MOUNTAINS_SITE_WALL);
        }
    }
}

static void spawn_wolf(void) {
    uint8_t i, tries;
    static const uint8_t rows[3] = {1, 3, 5};
    for (i = 0; i < MAXU; i++) if (!u[i].type) break;
    if (i == MAXU) return;
    for (tries = 0; tries < 3; tries++) {
        spawn_row = (spawn_row + 1) % 3;
        if (passable(rows[spawn_row] * MAP_W + 9, 1)) break;
    }
    place(&u[i], U_WOLF, 9, rows[spawn_row]);
    u[i].x = 160;
    u[i].flip = 1;
    u[i].task = T_HUNT;
    pending--;
}

/* ---------------------------------------------------------------- input */

static void command(void) {
    uint8_t c = ccy * MAP_W + ccx, i, m = cur[c];
    Unit *p, *w;
    /* clicking a friend selects it */
    for (i = 0; i < MAXU; i++) {
        if (u[i].type && u[i].type != U_WOLF && !u[i].ko && u[i].cx == ccx && u[i].cy == ccy && i != sel) {
            sel = i;
            sfx(SFX_BLIP);
            if (hud_draw) hud_draw();
            return;
        }
    }
    if (sel == 255 || !u[sel].type) { say_hud("A FRIEND FIRST! (SELECT)"); return; }
    p = &u[sel];
    if (p->ko) { say_hud("THEY NEED A REST."); return; }
    w = wolf_at(c);
    sfx(SFX_BLIP);
    if (w) {
        if (p->type == U_SQ) { say_hud("SQUIRRELS DON'T FIGHT!"); return; }
        order(p, T_FIGHT, c);
        p->target = (uint8_t)(w - u);
    } else if (m == MT_MOUNTAINS_PINE) {
        if (p->type == U_BADGER) { say_hud("BADGERS DIG, NOT CHOP."); return; }
        if (!wood_at[c]) { say_hud("THAT PINE IS BARE."); return; }
        order(p, T_GATHER, c);
    } else if (m == MT_MOUNTAINS_SITE_BRIDGE || m == MT_MOUNTAINS_SITE_WALL) {
        uint8_t cost = m == MT_MOUNTAINS_SITE_BRIDGE ? ms->bridge_cost : ms->wall_cost;
        if (p->type == U_SQ) { say_hud("SQUIRRELS CAN'T BUILD."); return; }
        if (wood < cost) { say_hud("NEED MORE WOOD!"); return; }
        order(p, T_BUILD, c);
        wood -= cost;
        p->refund = cost;
        if (hud_draw) hud_draw();
    } else if (m == MT_MOUNTAINS_DEN || !(mflags[m] & F_SOLID)) {
        order(p, T_MOVE, c);
    } else {
        say_hud("CAN'T GO THERE.");
    }
}

static void next_friend(void) {
    uint8_t i, n = sel;
    for (i = 0; i < MAXU; i++) {
        n = (n + 1) % MAXU;
        if (u[n].type && u[n].type != U_WOLF && !u[n].ko) {
            sel = n;
            ccx = u[n].cx;
            ccy = u[n].cy;
            sfx(SFX_BLIP);
            if (hud_draw) hud_draw();
            return;
        }
    }
}

static void cursor(void) {
    uint8_t dir = keys & (J_LEFT | J_RIGHT | J_UP | J_DOWN);
    if (!dir) { rep = 0; return; }
    if (rep == 0 || rep == 14 || (rep > 14 && ((rep - 14) % 5) == 0)) {
        if ((keys & J_LEFT) && ccx > 0) ccx--;
        if ((keys & J_RIGHT) && ccx < MAP_W - 1) ccx++;
        if ((keys & J_UP) && ccy > 0) ccy--;
        if ((keys & J_DOWN) && ccy < MAP_H - 1) ccy++;
    }
    if (rep < 250) rep++;
}

/* ---------------------------------------------------------------- draw */

static void draw(void) {
    uint8_t i, tile, prop, s;
    Unit *p;
    spr16(0, ccx << 4, ccy << 4, SPR_CURSOR, SPAL_CURSOR);
    if ((fc & 16) == 0) move_sprite(0, (ccx << 4) + 8, (ccy << 4) + 16); /* keep */
    if (sel != 255 && u[sel].type && !u[sel].ko)
        spr16(2, (uint8_t)u[sel].x, (uint8_t)u[sel].y + 4, SPR_SELECT, SPAL_SELECT);
    else hide16(2);
    for (i = 0; i < MAXU; i++) {
        p = &u[i];
        s = 4 + i * 2;
        if (!p->type || p->ko || p->x >= 160) { hide16(s); continue; }
        switch (p->type) {
        case U_KIT: tile = (fc & 8) ? SPR_KIT_WALK : SPR_KIT_SIT; prop = SPAL_KIT_SIT; break;
        case U_SQ: tile = (fc & 8) ? SPR_SQUIRREL_A : SPR_SQUIRREL_B; prop = SPAL_SQUIRREL_A; break;
        case U_BADGER: tile = (fc & 8) ? SPR_BADGER_A : SPR_BADGER_B; prop = SPAL_BADGER_A; break;
        default: tile = (fc & 8) ? SPR_WOLF_A : SPR_WOLF_B; prop = SPAL_WOLF_A; break;
        }
        if (p->task == T_IDLE && p->type != U_WOLF) tile = p->type == U_KIT ? SPR_KIT_SIT : p->type == U_SQ ? SPR_SQUIRREL_A : SPR_BADGER_A;
        if (p->carry && (fc & 32)) tile = SPR_WOODBIT, prop = SPAL_WOODBIT;
        if (p->flip) prop |= S_FLIPX;
        spr16(s, (uint8_t)p->x, (uint8_t)p->y, tile, prop);
    }
}

/* ---------------------------------------------------------------- mission */

static void setup(uint8_t m) {
    uint8_t i;
    const uint8_t *d;
    ms = &missions[m];
    mflags = mountains_flags;
    memset(u, 0, sizeof(u));
    for (i = 0; i < 80; i++) { cxo[i] = i % MAP_W; cyo[i] = i / MAP_W; }
    for (i = 0; i < 80; i++) {
        cur[i] = ms->map[i];
        wood_at[i] = cur[i] == MT_MOUNTAINS_PINE ? 2 : 0;
        bhp[i] = 0;
        regrow[i] = 0;
        if (cur[i] == MT_MOUNTAINS_DEN) den_cell = i;
    }
    d = ms->units;
    {
        uint8_t posts = 0;
        for (i = 0; d[0] != 255; i++, d += 3) {
            place(&u[i], d[0] + 1, d[1], d[2]);
            if (u[i].type == U_BADGER) u[i].post = den_cell + (posts++ ? MAP_W + 1 : 1 - MAP_W);
        }
    }
    wood = ms->wood;
    den_hp = 12;
    tries++;
    sel = 0;
    ccx = u[0].cx; ccy = u[0].cy;
    frames_left = (uint16_t)ms->timer * 60;
    elapsed = 0;
    wave_i = 0; pending = 0; spawn_t = 0;
    msg_t = 0;
    map_ver = 1; wolf_ver = 0;
    won = lost = 0;
    hide_all_sprites();
    draw_map(cur);
}

uint8_t play_mission(uint8_t m) BANKED {
    uint8_t i;
    fade_out();
    load_act(ACT_MOUNTAINS);
    hud_draw = hud;
    setup(m);
    music_play(SONG_MOUNTAIN);
    hud_show();
    draw();
    fade_in();
    if (m == 0)
        say("THE SQUIRRELS WANT TO HELP!\fD-PAD MOVES THE CURSOR. A ON A FRIEND SELECTS THEM, THEN A ON A PINE TO CHOP OR ANYWHERE TO WALK.\fSELECT HOPS BETWEEN FRIENDS. CHOP 6 WOOD, HAVE KIT BUILD THE BRIDGE, THEN WALK KIT TO THE FLAG!");
    else
        say("WOLVES WILL COME FROM THE EAST. THE BADGERS GUARD THE DEN ON THEIR OWN.\fKEEP THE SQUIRRELS CHOPPING, AND BUILD BARRICADES ON THE DOTTED SPOTS (3 WOOD EACH, KIT OR A BADGER).\fHOLD OUT UNTIL THE STORM PASSES!");
    for (;;) {
        frame();
        read_keys();
        fc++;
        if (pressed & J_START) {
            say(m == 0 ? "GOAL: BUILD THE BRIDGE (6 WOOD, KIT OR A BADGER) AND GET KIT TO THE FLAG." :
                         "GOAL: PROTECT THE DEN UNTIL THE CLOCK RUNS OUT. BADGERS FIGHT, SQUIRRELS CHOP.");
            continue;
        }
        cursor();
        if (pressed & J_A) command();
        if (pressed & J_B) { sel = 255; if (hud_draw) hud_draw(); }
        if (pressed & J_SELECT) next_friend();

        for (i = 0; i < MAXU; i++) {
            if (u[i].type == U_WOLF) wolf_think(&u[i]);
            else if (u[i].type) friend_think(&u[i], i);
        }

        if (msg_t && --msg_t == 0 && hud_draw) hud_draw();

        /* stumps grow back */
        if ((fc & 7) == 0) {
            for (i = 0; i < 80; i++) {
                if (regrow[i] && --regrow[i] == 0) {
                    uint8_t k, busy = 0;
                    for (k = 0; k < MAXU; k++) if (u[k].type && ucell(&u[k]) == i) busy = 1;
                    if (busy) regrow[i] = 4;
                    else { set_cell(i, MT_MOUNTAINS_PINE); wood_at[i] = 2; }
                }
            }
        }

        if (ms->timer) {
            elapsed++;
            if (frames_left) frames_left--;
            if ((frames_left % 60) == 0 && hud_draw) hud_draw();
            if (ms->waves[wave_i] != 255 && elapsed >= (uint16_t)ms->waves[wave_i] * 60) {
                static char wmsg[] = "AWOOO! 0 WOLVES ARE COMING FROM THE EAST!";
                pending += ms->waves[wave_i + 1];
                wmsg[7] = '0' + ms->waves[wave_i + 1];
                wave_i += 2;
                say(wmsg);
                say_hud("WOLVES! AWOOO!");
            }
            if (pending && ++spawn_t >= 45) {
                uint8_t alive = 0;
                spawn_t = 0;
                for (i = 0; i < MAXU; i++) if (u[i].type == U_WOLF) alive++;
                if (alive < MAXWOLF) spawn_wolf();
            }
            if (!den_hp) lost = 1;
            if (!frames_left) won = 1;
        } else {
            /* mission 1: Kit on the flag */
            for (i = 0; i < MAXU; i++)
                if (u[i].type == U_KIT && cur[ucell(&u[i])] == MT_MOUNTAINS_FLAG && u[i].x == u[i].cx << 4 && u[i].y == u[i].cy << 4) won = 1;
        }
        draw();
        if (won) {
            for (i = 0; i < MAXU; i++) if (u[i].type == U_WOLF) u[i].type = U_NONE;
            draw();
            sfx(SFX_WIN);
            say(m == 0 ? "THE BRIDGE HOLDS! THE SQUIRRELS CHEER." : "THE STORM PASSES AND THE WOLVES SLINK AWAY. THE DEN IS SAFE!");
            return 1;
        }
        if (lost) {
            say("THE WOLVES RAIDED THE DEN! LET'S TRY THAT AGAIN.");
            return 0;
        }
    }
}

/* ------------------------------------------------------------------ ending */

void play_ending(void) BANKED {
    uint8_t i, t, kit_x = 112, kit_f = 0;
    int16_t x;
    hud_draw = 0;
    fade_out();
    hide_all_sprites();
    hud_hide();
    load_act(ACT_MOUNTAINS);
    draw_map(ending_map);
    music_play(SONG_ENDING);
    /* Tetra in front of the cabin */
    spr16(2, 100, 50, SPR_HUMAN_TOP, SPAL_HUMAN_TOP | S_FLIPX);
    spr16(4, 100, 66, SPR_HUMAN_BOT, SPAL_HUMAN_TOP | S_FLIPX);
    fade_in();
    for (x = -16; x < 76; x += 1) {
        frame();
        spr16(0, (uint8_t)x, 59, ((x >> 2) & 1) ? SPR_KIT_WALK : SPR_KIT_SIT, SPAL_KIT_SIT);
    }
    spr16(0, 76, 59, SPR_KIT_HAPPY, SPAL_KIT_SIT);
    say("TETRA: ...KIT?!");
    spr16(2, 100, 50, SPR_HUMAN_WAVE_TOP, SPAL_HUMAN_TOP | S_FLIPX);
    for (t = 0; t < 60; t++) {
        frame();
        spr16(6, 88, 40 - (t >> 2), SPR_HEART, SPAL_HEART);
        spr16(0, 76, (t & 8) ? 57 : 59, SPR_KIT_HAPPY, SPAL_KIT_SIT);
    }
    hide16(6);
    say("TETRA: THERE YOU ARE! I CAME BACK AND THE BAR WAS EMPTY.\fI CLIMBED ALL THE WAY UP HERE LOOKING FOR YOU.\fKIT WAGS SO HARD HE ALMOST FALLS OVER.\fTETRA: COME ON, LITTLE GUY. LET'S GO HOME.");

    /* back on the bar */
    fade_out();
    hide_all_sprites();
    hud_hide(); /* say() brings the HUD window back; it would cover rows 16-17 */
    for (i = 0; i < 80; i++) draw_mt(i % MAP_W, i / MAP_W, i < MAP_W ? MT_MOUNTAINS_BAR : MT_MOUNTAINS_BLACK);
    {
        static const uint16_t night[4] = {RGB8(0x1c, 0x1c, 0x2a), RGB8(0x3a, 0x3a, 0x50), RGB8(0xe0, 0x7b, 0x3c), RGB8(0xf4, 0xec, 0xd8)};
        memcpy(&pal_bg[24], night, 8);
    }
    VBK_REG = 1;
    fill_bkg_rect(1, 0, 10, 1, 0x0E);
    fill_bkg_rect(0, 6, 20, 12, 0x0E);
    VBK_REG = 0;
    fill_bkg_rect(1, 0, 10, 1, 0);
    bkg_print(1, 0, "1 2 3 4 5");
    fill_bkg_rect(0, 6, 20, 12, 0);
    spr16(0, 112, 1, SPR_KIT_SIT, SPAL_KIT_SIT);
    spr16(2, 126, 1, SPR_LAPTOP, SPAL_LAPTOP);
    fade_in();
    bkg_print(4, 8, "KIT IS HOME.");
    for (t = 0; t < 120; t++) {
        frame();
        spr16(0, 112, 1, (t & 8) ? SPR_KIT_HAPPY : SPR_KIT_SIT, SPAL_KIT_SIT);
    }
    if (cursors == CURSOR_ALL) {
        /* the cursor wiggles past again. this time Kit is ready */
        uint8_t px = 0, kxp = 112;
        bkg_print(2, 10, "...THEN A CURSOR");
        bkg_print(3, 11, "WIGGLES PAST.");
        /* it glides in over the workspaces and wiggles; Kit watches, then crouches */
        for (t = 0; t < 130; t++) {
            frame();
            if (px < 84) px++;
            spr16(4, px + (px == 84 ? ((t >> 2) & 1) : 0), 2 + ((t >> 3) & 1), SPR_POINTER, SPAL_POINTER);
            spr16(0, kxp, 1, t > 110 ? SPR_KIT_WALK : SPR_KIT_SIT, SPAL_KIT_SIT | S_FLIPX);
        }
        /* pounce, and land on the bar */
        sfx(SFX_POUNCE);
        for (t = 0; t < 16; t++) {
            frame();
            kxp -= (t & 1) ? 2 : 1;
            spr16(0, kxp, 1 - (t < 8 ? t >> 1 : (16 - t) >> 1), SPR_KIT_POUNCE, SPAL_KIT_SIT | S_FLIPX);
        }
        sfx(SFX_WIN);
        hide16(4);
        spr16(6, px, 1, SPR_SPARK, SPAL_SPARK);
        for (t = 0; t < 40; t++) {
            frame();
            spr16(0, kxp, (t & 8) ? 0 : 1, SPR_KIT_HAPPY, SPAL_KIT_SIT | S_FLIPX);
        }
        hide16(6);
        kit_x = kxp; kit_f = S_FLIPX;
        fill_bkg_rect(0, 10, 20, 2, 0);
        bkg_print(1, 10, "THIS TIME, KIT GOT");
        bkg_print(1, 11, "IT. AND STAYED PUT.");
        for (t = 0; t < 90; t++) frame();
        bkg_print(6, 13, "THE END");
        bkg_print(1, 15, "THANKS FOR PLAYING!");
        bkg_print(1, 17, "ALL 6 CURSORS FOUND");
    } else {
        bkg_print(6, 11, "THE END");
        bkg_print(1, 14, "THANKS FOR PLAYING!");
        bkg_print(1, 16, "STRAY CURSORS: 0/6");
        {
            uint8_t ch = font_tile('0' + cursor_count());
            set_bkg_tiles(16, 16, 1, 1, &ch);
        }
    }
    for (;;) {
        frame();
        read_keys();
        t++;
        spr16(0, kit_x, 1, (t & 16) ? SPR_KIT_SIT : SPR_KIT_HAPPY, SPAL_KIT_SIT | kit_f);
        if (pressed & (J_START | J_A)) break;
    }
}

