#include "game.h"

extern const uint16_t note_freq[];
extern const uint8_t *const song_lead[];
extern const uint8_t *const song_bass[];
extern const uint8_t song_tempo[];

static const uint8_t *lead_start, *lead_p, *bass_start, *bass_p;
static uint8_t lead_left, bass_left, tick, tempo, playing;

/* sfx sequencer on channel 1: up to 4 (note, frames) steps */
static const uint8_t *sfx_p;
static uint8_t sfx_left, sfx_env;

static const uint8_t wave[16] = {0x01, 0x23, 0x45, 0x67, 0x89, 0xAB, 0xCD, 0xEF,
                                 0xFE, 0xDC, 0xBA, 0x98, 0x76, 0x54, 0x32, 0x10};

/* note indexes: C2 = 1, so C5 = 37, C6 = 49, C7 = 61 */
static const uint8_t s_pickup[] = {49, 3, 53, 3, 56, 3, 61, 6, 0};
static const uint8_t s_gate[] = {44, 6, 49, 10, 0};
static const uint8_t s_blip[] = {58, 3, 0};
static const uint8_t s_build[] = {37, 4, 41, 4, 44, 4, 49, 8, 0};
static const uint8_t s_win[] = {49, 6, 53, 6, 56, 6, 61, 16, 0};
static const uint8_t s_crystal[] = {53, 3, 60, 3, 65, 8, 0};
static const uint8_t s_bridge[] = {44, 4, 49, 4, 53, 8, 0};

void sound_init(void) {
    uint8_t i;
    NR52_REG = 0x80;
    NR50_REG = 0x77;
    NR51_REG = 0xFF;
    NR30_REG = 0x00;
    for (i = 0; i < 16; i++) (&AUD3WAVE[0])[i] = wave[i];
    add_VBL(music_tick);
}

void music_play(uint8_t song) {
    __critical {
        lead_start = lead_p = song_lead[song];
        bass_start = bass_p = song_bass[song];
        tempo = song_tempo[song];
        lead_left = bass_left = 1;
        tick = 1;
        playing = 1;
    }
}

void music_stop(void) {
    playing = 0;
    NR22_REG = 0;
    NR24_REG = 0x80;
    NR32_REG = 0;
}

static void play_lead(uint8_t n) {
    if (!n) { NR22_REG = 0x00; NR24_REG = 0x80; return; }
    uint16_t f = note_freq[n];
    NR21_REG = 0x80;
    NR22_REG = 0x74;
    NR23_REG = (uint8_t)f;
    NR24_REG = 0x80 | (f >> 8);
}

static void play_bass(uint8_t n) {
    if (!n) { NR32_REG = 0x00; return; }
    uint16_t f = note_freq[n];
    NR30_REG = 0x80;
    NR32_REG = 0x40;
    NR33_REG = (uint8_t)f;
    NR34_REG = 0x80 | (f >> 8);
}

static void sfx_step(void) {
    uint8_t n = sfx_p[0];
    if (!n) { sfx_p = 0; return; }
    uint16_t f = note_freq[n];
    NR10_REG = 0x00;
    NR11_REG = 0x80;
    NR12_REG = sfx_env;
    NR13_REG = (uint8_t)f;
    NR14_REG = 0x80 | (f >> 8);
    sfx_left = sfx_p[1];
    sfx_p += 2;
}

void music_tick(void) {
    if (sfx_p && --sfx_left == 0) sfx_step();
    if (!playing) return;
    if (--tick) return;
    tick = tempo;
    if (--lead_left == 0) {
        if (*lead_p == 255) lead_p = lead_start;
        play_lead(lead_p[0]);
        lead_left = lead_p[1];
        lead_p += 2;
    }
    if (--bass_left == 0) {
        if (*bass_p == 255) bass_p = bass_start;
        play_bass(bass_p[0]);
        bass_left = bass_p[1];
        bass_p += 2;
    }
}

static void noise(uint8_t env, uint8_t poly) {
    NR41_REG = 0x00;
    NR42_REG = env;
    NR43_REG = poly;
    NR44_REG = 0x80;
}

static void seq(const uint8_t *p, uint8_t env) {
    __critical {
        sfx_env = env;
        sfx_p = p;
        sfx_step();
    }
}

void sfx(uint8_t id) {
    switch (id) {
    case SFX_POUNCE:
        noise(0x81, 0x22);
        NR10_REG = 0x16; NR11_REG = 0x80; NR12_REG = 0x92; NR13_REG = 0x00; NR14_REG = 0x86;
        sfx_p = 0;
        break;
    case SFX_HURT:
        NR10_REG = 0x1C; NR11_REG = 0x40; NR12_REG = 0xF3; NR13_REG = 0x80; NR14_REG = 0x87;
        sfx_p = 0;
        noise(0x92, 0x55);
        break;
    case SFX_PICKUP: seq(s_pickup, 0xA2); break;
    case SFX_PUSH: noise(0x72, 0x71); break;
    case SFX_GATE: seq(s_gate, 0xC4); noise(0xA4, 0x63); break;
    case SFX_BLIP: seq(s_blip, 0x61); break;
    case SFX_CHOP: noise(0x91, 0x34); break;
    case SFX_BUILD: seq(s_build, 0xA3); break;
    case SFX_BONK: noise(0xF3, 0x80); break;
    case SFX_WIN: seq(s_win, 0xC4); break;
    case SFX_CRYSTAL: seq(s_crystal, 0xB3); break;
    case SFX_BRIDGE: seq(s_bridge, 0xB3); noise(0x62, 0x61); break;
    }
}
