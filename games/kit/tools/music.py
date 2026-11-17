#!/usr/bin/env python3
"""Songs -> src/music.c. Lead plays on channel 2, bass on channel 3 (the wave
channel sounds an octave below the same register value)."""
import os

ROOT = os.path.join(os.path.dirname(__file__), "..")
SEMI = {"C": 0, "C#": 1, "Db": 1, "D": 2, "D#": 3, "Eb": 3, "E": 4, "F": 5, "F#": 6, "Gb": 6,
        "G": 7, "G#": 8, "Ab": 8, "A": 9, "A#": 10, "Bb": 10, "B": 11}


def note_index(n):
    name, octv = n[:-1], int(n[-1])
    return (octv - 2) * 12 + SEMI[name] + 1  # C2 = 1


def freq_table():
    out = [0]
    for i in range(1, 73):
        midi = 36 + i - 1
        f = 440 * 2 ** ((midi - 69) / 12)
        out.append(max(0, min(2047, round(2048 - 131072 / f))))
    return out


def parse(s):
    out = []
    toks = s.replace("|", " ").split()
    for a, b in zip(toks[::2], toks[1::2]):
        out += [0 if a == "R" else note_index(a), int(b)]
    return out + [255]


def bars(chords, pattern):
    """Bass from chord roots: pattern is a list of (interval_name, ticks)."""
    s = []
    for root in chords:
        r = note_index(root)
        for iv, d in pattern:
            s += [r + iv, d]
    return s + [255]


SONGS = {
    "WOODS": (8,
        "E5 1 G5 1 A5 2 G5 1 E5 1 D5 2 | C5 1 D5 1 E5 1 G5 1 E5 2 D5 2 | E5 1 G5 1 A5 2 C6 1 B5 1 A5 2 | G5 2 E5 1 D5 1 C5 4 |"
        "F5 2 A5 2 G5 2 E5 2 | F5 1 E5 1 D5 1 C5 1 D5 4 | E5 2 G5 2 A5 1 G5 1 E5 2 | D5 1 E5 1 D5 1 B4 1 C5 4",
        bars(["C4", "C4", "F4", "G4", "F4", "D4", "C4", "G4"], [(0, 2), (7, 2), (12, 2), (7, 2)])),
    "CAVES": (12,
        "A4 2 C5 2 E5 4 | D5 2 C5 2 B4 4 | C5 2 E5 2 A5 4 | G#5 4 E5 4 | F5 2 E5 2 D5 4 | C5 2 B4 2 A4 4 | B4 2 C5 2 D5 2 B4 2 | A4 8",
        bars(["A4", "E4", "A4", "E4", "D4", "A4", "E4", "A4"], [(0, 4), (7, 2), (12, 2)])),
    "MOUNTAIN": (7,
        "D5 1 F5 1 A5 2 G5 1 F5 1 E5 2 | D5 1 E5 1 F5 1 G5 1 A5 4 | Bb5 2 A5 1 G5 1 F5 2 E5 2 | F5 1 E5 1 D5 1 C#5 1 D5 4 |"
        "C5 1 D5 1 F5 2 E5 1 D5 1 C5 2 | D5 1 F5 1 A5 1 C6 1 A5 4 | Bb5 1 A5 1 G5 1 F5 1 G5 2 A5 2 | D5 8",
        bars(["D4", "D4", "Bb3", "A3", "C4", "D4", "G3", "D4"], [(0, 1), (0, 1), (7, 1), (0, 1), (12, 1), (0, 1), (7, 1), (0, 1)])),
    "ENDING": (12,
        "A5 2 G5 2 F5 4 | C5 2 F5 2 A5 4 | Bb5 2 A5 2 G5 2 F5 2 | G5 8 | A5 2 G5 2 F5 4 | D5 2 F5 2 Bb5 4 | A5 2 G5 2 E5 2 G5 2 | F5 8",
        bars(["F4", "F4", "Bb3", "C4", "F4", "Bb3", "C4", "F4"], [(0, 4), (7, 2), (12, 2)])),
    "BOSS": (6,
        "E5 1 E5 1 G5 1 E5 1 A5 1 E5 1 Bb5 1 A5 1 | E5 1 E5 1 G5 1 E5 1 D5 2 B4 2 | E5 1 E5 1 G5 1 E5 1 A5 1 E5 1 Bb5 1 A5 1 |"
        "C6 1 B5 1 A5 1 G5 1 F#5 2 E5 2 | G5 1 F#5 1 E5 1 D#5 1 E5 4",
        bars(["E4", "E4", "E4", "C4", "B3"], [(0, 1), (12, 1)] * 4)),
    "TITLE": (10,
        "C5 2 E5 2 G5 2 E5 2 | F5 2 A5 2 G5 4 | E5 2 G5 2 C6 2 B5 2 | A5 4 G5 4 | F5 2 E5 2 D5 2 F5 2 | E5 2 D5 2 C5 4 | D5 2 E5 2 F5 2 D5 2 | C5 8",
        bars(["C4", "F4", "C4", "F4", "F4", "C4", "G4", "C4"], [(0, 4), (7, 4)])),
}
ORDER = ["WOODS", "CAVES", "MOUNTAIN", "ENDING", "BOSS", "TITLE"]


def main():
    c = ['#include <stdint.h>\n']
    ft = freq_table()
    c.append(f"const uint16_t note_freq[{len(ft)}] = {{{','.join(map(str, ft))}}};\n")
    for name in ORDER:
        tempo, lead, bass = SONGS[name]
        l = parse(lead)
        c.append(f"static const uint8_t {name.lower()}_lead[] = {{{','.join(map(str, l))}}};\n")
        c.append(f"static const uint8_t {name.lower()}_bass[] = {{{','.join(map(str, bass))}}};\n")
        lt = sum(l[1:-1:2])
        bt = sum(bass[1:-1:2])
        print(f"{name}: lead {lt} ticks, bass {bt} ticks")
    c.append("const uint8_t *const song_lead[] = {" + ",".join(f"{n.lower()}_lead" for n in ORDER) + "};\n")
    c.append("const uint8_t *const song_bass[] = {" + ",".join(f"{n.lower()}_bass" for n in ORDER) + "};\n")
    c.append("const uint8_t song_tempo[] = {" + ",".join(str(SONGS[n][0]) for n in ORDER) + "};\n")
    with open(os.path.join(ROOT, "src", "music.c"), "w") as f:
        f.write("".join(c))


if __name__ == "__main__":
    main()
