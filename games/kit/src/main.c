#include <string.h>
#include "game.h"
#include "gfx.h"
#include "rooms.h"

extern void (*hud_draw)(void);

#define SCENE_WOODS 0
#define SCENE_CAVES 1
#define SCENE_BRIDGE 2
#define SCENE_STORM 3
#define SCENE_END 4

static const char INTRO[] =
    "TETRA WENT AFK.\f"
    "KIT, THE LITTLE FOX WHO LIVES ON TETRA'S STATUS BAR, WAITED. AND WAITED.\f"
    "THEN A CURSOR WIGGLED PAST, AND KIT POUNCED...\f"
    "...RIGHT OFF THE EDGE OF THE BAR.\f"
    "THUMP. KIT LANDED IN THE WOODS, FAR BELOW.\nSOMEWHERE UP THE MOUNTAIN, TETRA IS LOOKING FOR HIM.";
static const char CAVE_TXT[] =
    "THE OWL'S CAVE WINDS DEEP UNDER THE MOUNTAIN.\f"
    "KIT CAN SMELL SNOW SOMEWHERE ABOVE. AND, VERY FAINTLY, TETRA'S HOODIE.\f"
    "PASSWORD FOR THIS ACT:\n\nMOSS";
static const char BRIDGE_TXT[] =
    "KIT CLIMBS OUT ONTO THE SNOWY SLOPES.\f"
    "A CHASM CUTS THE TRAIL IN TWO. TWO SQUIRRELS PEEK OUT FROM THE PINES.\f"
    "'A FOX WITH A PLAN? WE'RE IN!'\f"
    "PASSWORD FOR THIS ACT:\n\nPINE";
static const char STORM_TXT[] =
    "ACROSS THE BRIDGE, TWO BADGERS KEEP A LITTLE MOUNTAIN CAMP.\f"
    "'A STORM IS COMING, AND THE WOLVES WITH IT.\f"
    "HOLD THE DEN WITH US, AND WE'LL SHOW YOU THE WAY TO THE SUMMIT CABIN.'\f"
    "PASSWORD FOR THIS ACT:\n\nHOWL";

/* ------------------------------------------------------------------ save */

#define SRAM ((volatile uint8_t *)0xA000)

static uint8_t load_scene(void) {
    uint8_t s = 255;
    ENABLE_RAM;
    SWITCH_RAM(0);
    if (SRAM[0] == 'K' && SRAM[1] == 'I' && SRAM[2] == 'T' && SRAM[3] <= SCENE_END) s = SRAM[3];
    DISABLE_RAM;
    return s;
}

static void save_scene(uint8_t s) {
    ENABLE_RAM;
    SWITCH_RAM(0);
    SRAM[0] = 'K'; SRAM[1] = 'I'; SRAM[2] = 'T'; SRAM[3] = s;
    DISABLE_RAM;
}

/* stray cursors: SRAM[4] holds the caught bits, SRAM[5] its complement as a check */
uint8_t cursors;

static void load_cursors(void) {
    ENABLE_RAM;
    SWITCH_RAM(0);
    cursors = (SRAM[0] == 'K' && (uint8_t)(SRAM[4] ^ SRAM[5]) == 0xFF) ? SRAM[4] & CURSOR_ALL : 0;
    DISABLE_RAM;
}

void save_cursors(void) {
    ENABLE_RAM;
    SWITCH_RAM(0);
    SRAM[4] = cursors;
    SRAM[5] = ~cursors;
    DISABLE_RAM;
}

uint8_t cursor_count(void) {
    uint8_t n = 0, m = cursors;
    while (m) { n += m & 1; m >>= 1; }
    return n;
}

/* ------------------------------------------------------------------ helpers */

static void banner(uint8_t y, const char *s) {
    uint8_t n = (uint8_t)strlen(s);
    VBK_REG = 1;
    fill_bkg_rect(0, y, 20, 1, 0x0F);
    VBK_REG = 0;
    fill_bkg_rect(0, y, 20, 1, 0);
    bkg_print((20 - n) >> 1, y, s);
}

static void wait_frames(uint8_t n) {
    while (n--) frame();
}

/* ------------------------------------------------------------------ passwords */

static const char *const passwords[] = {"MOSS", "PINE", "HOWL"}; /* scenes 1..3 */

/* returns a scene, or 255 if cancelled */
static uint8_t enter_password(void) {
    char w[5] = "AAAA";
    uint8_t pos = 0, i, j, t = 0, a = UI_ARROW, z = 0;
    banner(14, "ENTER PASSWORD");
    banner(15, "");
    banner(16, "UP/DOWN A:OK B:BACK");
    banner(17, "");
    for (;;) {
        frame();
        read_keys();
        t++;
        if (pressed & J_UP) w[pos] = w[pos] == 'Z' ? 'A' : w[pos] + 1;
        if (pressed & J_DOWN) w[pos] = w[pos] == 'A' ? 'Z' : w[pos] - 1;
        if ((pressed & J_RIGHT) && pos < 3) pos++;
        if ((pressed & J_LEFT) && pos > 0) pos--;
        bkg_print(8, 15, w);
        for (i = 0; i < 4; i++) set_bkg_tiles(8 + i, 17, 1, 1, (i == pos && (t & 16)) ? &a : &z);
        if (pressed & J_B) { sfx(SFX_BLIP); return 255; }
        if (pressed & J_A) {
            for (j = 0; j < 3; j++) {
                const char *p = passwords[j];
                if (p[0] == w[0] && p[1] == w[1] && p[2] == w[2] && p[3] == w[3]) { sfx(SFX_WIN); return j + 1; }
            }
            sfx(SFX_HURT);
        }
    }
}

/* ------------------------------------------------------------------ title */

static uint8_t title(void) {
    uint8_t saved = load_scene(), choice = 0, t = 0, kxp = 0;
    hud_draw = 0;
    fade_out();
    hide_all_sprites();
    hud_hide();
    load_act(ACT_WOODS);
    draw_title_bg();
    banner(3, "");
    banner(4, "KIT'S WAY HOME");
    banner(5, "");
    banner(14, "");
    banner(15, saved != 255 ? "  CONTINUE  NEW GAME" : "PRESS START");
    banner(16, "SELECT: PASSWORD");
    banner(17, "");
    music_play(SONG_TITLE);
    fade_in();
    for (;;) {
        frame();
        read_keys();
        t++;
        /* Kit pads back and forth across the clearing */
        if (t & 1) kxp++;
        spr16(0, 40 + ((kxp < 128 ? kxp : 255 - kxp) >> 1), 92, (t & 8) ? SPR_KIT_WALK : SPR_KIT_SIT,
              SPAL_KIT_SIT | (kxp >= 128 ? S_FLIPX : 0));
        if (saved != 255) {
            uint8_t a = UI_ARROW, b = 0;
            if (pressed & (J_LEFT | J_RIGHT)) { choice ^= 1; sfx(SFX_BLIP); }
            set_bkg_tiles(1, 15, 1, 1, choice == 0 ? &a : &b);
            set_bkg_tiles(11, 15, 1, 1, choice == 1 ? &a : &b);
        }
        if (pressed & J_SELECT) {
            uint8_t sc;
            sfx(SFX_BLIP);
            sc = enter_password();
            if (sc != 255) { hide_all_sprites(); return sc; }
            banner(14, "");
            banner(15, saved != 255 ? "  CONTINUE  NEW GAME" : "PRESS START");
            banner(16, "SELECT: PASSWORD");
            banner(17, "");
            continue;
        }
        if (pressed & (J_START | J_A)) {
            sfx(SFX_WIN);
            wait_frames(20);
            hide_all_sprites();
            if (saved != 255 && choice == 0) return saved;
            cursors = 0; /* a new game starts the cursor hunt over */
            save_cursors();
            return 0;
        }
    }
}

/* ------------------------------------------------------------------ main */

void main(void) {
    uint8_t scene;
    if (_cpu == CGB_TYPE) cpu_fast();
    video_init();
    sound_init();
    for (;;) {
        load_cursors();
        scene = title();
        for (;;) {
            save_scene(scene);
            if (scene == SCENE_WOODS) { story(INTRO); play_act(ACT_WOODS); }
            else if (scene == SCENE_CAVES) { story(CAVE_TXT); play_act(ACT_CAVES); }
            else if (scene == SCENE_BRIDGE) { story(BRIDGE_TXT); while (!play_mission(0)) ; }
            else if (scene == SCENE_STORM) { story(STORM_TXT); while (!play_mission(1)) ; }
            else { play_ending(); save_scene(SCENE_WOODS); break; }
            scene++;
        }
    }
}
