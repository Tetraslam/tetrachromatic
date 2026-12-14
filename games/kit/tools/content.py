#!/usr/bin/env python3
"""Rooms, objects, and RTS maps -> src/rooms.c / src/rooms.h.

Every puzzle room is checked by a BFS solver that models the engine's rules:
pushing (Kit stays put), logs into water become bridges, ice slides Kit and
blocks, pounce breaks cracked rock and toggles crystals, gates open while every
plate holds a boulder. The build fails if a room cannot reach its goal.
"""
import os, sys
from collections import deque
sys.path.insert(0, os.path.dirname(__file__))
from art import ACTS

ROOT = os.path.join(os.path.dirname(__file__), "..")
W, H = 10, 8

LEGEND = {
    "woods": {".": "GRASS", ",": "GRASS2", "T": "TREE", "~": "WATER", "=": "BRIDGE", ":": "PATH",
              "*": "FLOWERS", "#": "BRAMBLE", "S": "SIGN", "L": "LOG", "b": "BERRY", "R": "CRACKED",
              "C": "CAVE", "G": "GATE", "g": "GATEOPEN", "o": "STUMP"},
    "caves": {".": "FLOOR", ",": "FLOOR2", "W": "WALL", "O": "BOULDER", "P": "PLATE", "G": "GATE",
              "g": "GATEOPEN", "_": "ICE", "x": "CRYSTAL_A", "A": "A_UP", "B": "B_DOWN", "E": "STAIRS",
              "R": "CRACKED", "m": "MUSHROOM", "Q": "BOULDERICE"},
    "mountains": {".": "SNOW", ",": "SNOW2", "R": "ROCK", "P": "PINE", "p": "PINESTUMP", "#": "CHASM",
                  "S": "SITE_BRIDGE", "=": "BRIDGE", "w": "SITE_WALL", "X": "BARRICADE", "D": "DEN",
                  "F": "FLAG", "C": "CABIN", "_": "BAR", " ": "BLACK"},
}
ACT_ID = {"woods": 0, "caves": 1, "mountains": 2}

# enemy types (keep in sync with src/game.h)
E_WASP_H, E_WASP_V, E_BOAR_H, E_BOAR_V, E_BAT, E_OWL, E_CURSOR = 1, 2, 3, 4, 5, 6, 7

# goal: ("edge", dir) where dir in NESW, or ("exit",) for an EXIT tile, or None (no check)
# cursor: (x, y) of the room's stray cursor; the solver checks Kit can reach it.
# Each one gets a bit in the save (in room order), so keep the total <= 8.
ROOMS = [
    # ---------------------------------------------------------------- woods
    dict(name="KIT'S LANDING", act="woods", exits={"E": 1}, map=[
        "TTTTTTTTTT",
        "T*..,..T.T",
        "T..S...b.T",
        "T.,....,..",
        "T...:::::.",
        "T*..:..,.T",
        "T,.*..*..T",
        "TTTTTTTTTT"],
        sign="A SIGN, IN TETRA'S HANDWRITING:\fIF FOUND, RETURN THIS FOX TO THE SUMMIT CABIN.\fD-PAD TO MOVE. A TO POUNCE. B TO READ OR TALK. START TO PAUSE.",
        objs=[], start=(2, 4), cursor=(6, 5)),
    dict(name="WASP HOLLOW", act="woods", exits={"W": 0, "E": 2}, map=[
        "TTTTTTTTTT",
        "TS.*..T.bT",
        "T.,...T..T",
        ".::::.R::.",
        "..,.:.T..T",
        "T*..:.T,.T",
        "T,..*.T*.T",
        "TTTTTTTTTT"],
        sign="THAT ROCK LOOKS CRACKED. A GOOD POUNCE MIGHT DO IT.\fPOUNCING STUNS WASPS TOO. BZZT.",
        objs=[(E_WASP_H, 1, 2, 4), (E_WASP_V, 7, 1, 5), (E_WASP_H, 1, 5, 3)], goal=("edge", "E"), entry=(0, 3),
        cursor=(8, 6)),
    dict(name="LOG RIVER", act="woods", exits={"W": 1, "E": 3}, map=[
        "TTTT~~TTTT",
        "TS..~~...T",
        "T.L.~~...T",
        "....~~..::",
        "T.T.~~.b.T",
        "T..L~~...T",
        "T...~~...T",
        "TTTT~~TTTT"],
        sign="LOGS FLOAT! PUSH ONE INTO THE RIVER TO MAKE A BRIDGE.\fTHIS RIVER IS TWO WIDE...\fSTUCK? SELECT RESETS THE ROOM.",
        objs=[], goal=("edge", "E"), entry=(0, 3)),
    dict(name="BOAR THICKET", act="woods", exits={"W": 2, "E": 4}, map=[
        "TTTTTTTTTT",
        "T....#...T",
        "T.##.#.#.T",
        "..#..#.#..",
        "T.#.##.#.T",
        "T.#....#.T",
        "T...b#...T",
        "TTTTTTTTTT"],
        sign=None,
        intro="SNORT! BOARS CHARGE IN STRAIGHT LINES. MAKE THEM BONK A TREE, THEN POUNCE.",
        objs=[(E_BOAR_V, 8, 1, 0), (E_BOAR_H, 3, 5, 0)], goal=("edge", "E"), entry=(0, 3), cursor=(6, 1)),
    dict(name="OWL'S CLEARING", act="woods", exits={"W": 3}, map=[
        "TTTTTCTTTT",
        "TT...G..TT",
        "T........T",
        ".........T",
        "T...**...T",
        "T........T",
        "TT..b...TT",
        "TTTTTTTTTT"],
        sign=None,
        intro="HOO HOO! WHO WANDERS MY CLEARING? NO FOX GETS PAST ME!",
        objs=[(E_OWL, 4, 2, 0)]),
    # ---------------------------------------------------------------- caves
    dict(name="CAVE MOUTH", act="caves", exits={"E": 6}, map=[
        "WWWWWWWWWW",
        "W....W...W",
        "W.O..W...W",
        "W....G....",
        "W..P.W...W",
        "W....W.m.W",
        "W....W...W",
        "WWWWWWWWWW"],
        sign=None,
        intro="IT'S DARK IN HERE. THAT GATE HAS A PRESSURE PLATE...\fBOULDERS ARE HEAVY. PUSH THEM, AND MIND THE CORNERS.",
        objs=[], start=(1, 3), goal=("edge", "E"), entry=(1, 3)),
    dict(name="TWO PLATES", act="caves", exits={"W": 5, "E": 7}, map=[
        "WWWWWWWWWW",
        "W...W...PW",
        "W.O.....WW",
        "...WW.O..W",
        "W..P..W..W",
        "W..W.....W",
        "W......WGW",
        "WWWWWWWWEW"],
        sign=None,
        objs=[(E_BAT, 7, 4, 0)], goal=("exit",), entry=(0, 3), next=7, cursor=(1, 6)),
    dict(name="ICE RINK", act="caves", exits={"E": 8}, map=[
        "WWWWWWWWWW",
        "WW___W_W_W",
        "WW___W___W",
        "W.___W___W",
        "WWQ__W__WW",
        "W__W___W_.",
        "W____W___W",
        "WWWWWWWWWW"],
        sign=None,
        intro="ICE! ONCE YOU START SLIDING, YOU DON'T STOP UNTIL YOU HIT SOMETHING.\fBOULDERS MAKE GOOD BRAKES.",
        objs=[], start=(1, 3), goal=("edge", "E"), entry=(1, 3)),
    dict(name="CRYSTAL HALL", act="caves", exits={"W": 7}, map=[
        "WWWWWWWWWW",
        "W.x.A..B.W",
        "W...A.xB.W",
        "W...AWWB.W",
        "W.m.A..B.W",
        "....A..B.W",
        "W...A..B.W",
        "WWWWWWWWEW"],
        sign=None,
        intro="CRYSTALS HUM IN THE DARK. POUNCE ONE AND THE COLORED BLOCKS SWAP.",
        objs=[(E_BAT, 6, 5, 0), (E_BAT, 8, 1, 0)], goal=("exit",), entry=(0, 5), next=9, cursor=(8, 3)),
    dict(name="DEEP GATE", act="caves", exits={}, map=[
        "WWWWWWWWWW",
        "W.._____PW",
        "W.O_W_x_WW",
        "W...A___.W",
        "W.WWWWWBWW",
        "W.R.....GW",
        "W.m.O..P.E",
        "WWWWWWWWWW"],
        sign=None,
        intro="FRESH AIR! THE WAY UP THE MOUNTAIN MUST BE CLOSE.",
        objs=[(E_BAT, 5, 5, 0)], start=(1, 1), goal=("exit",), entry=(1, 1), cursor=(3, 6)),
]

# act starts: (room index)
ACT_START = {"woods": 0, "caves": 5}

RTS = [
    dict(name="THE BRIDGE", map=[
        "RRRRRRRRRR",
        "RP.P..#..R",
        "R..P..#.FR",
        "RD....S..R",
        "R.P...#..R",
        "RP..P.#..R",
        "R.....#..R",
        "RRRRRRRRRR"],
        units=[(0, 2, 3), (1, 2, 2), (1, 3, 4)],  # (type, x, y): 0 kit 1 squirrel 2 badger
        wood=0, bridge_cost=6, wall_cost=2, timer=0, waves=[]),
    dict(name="THE STORM", map=[
        "RRRRRRRRRR",
        "RP.P..w...",
        "R.P...w..R",
        "RD....w...",
        "R.P...w..R",
        "RP..P.w...",
        "R..P..w..R",
        "RRRRRRRRRR"],
        units=[(0, 2, 3), (1, 2, 2), (1, 3, 4), (2, 4, 2), (2, 4, 4)],
        wood=4, bridge_cost=6, wall_cost=3, timer=150,
        waves=[(15, 3), (45, 3), (80, 4), (115, 5)]),  # (second, wolves)
]

ENDING = [
    "RP......PR",
    "P.,.......",
    "......C...",
    "..........",
    ".,......,.",
    "..........",
    "P...,....P",
    "RRRRRRRRRR",
]


# ----------------------------------------------------------------------------- solver

def mt_flags(act):
    names = [m[0] for m in ACTS[act]["metatiles"]]
    return {n: ACTS[act]["metatiles"][i][2] for i, n in enumerate(names)}


DIRS = {"N": (0, -1), "S": (0, 1), "E": (1, 0), "W": (-1, 0)}


def solve(room, target=None):
    """BFS to the room's goal, or (with target) to standing on cell target."""
    ract = room["act"]
    grid = [list(r) for r in room["map"]]
    blocks, plates, logs = set(), set(), set()
    for y in range(H):
        for x in range(W):
            c = grid[y][x]
            if ract == "caves" and c in "OQ":
                blocks.add((x, y))
                grid[y][x] = "_" if c == "Q" else "."
            if ract == "woods" and c == "L":
                logs.add((x, y))
                grid[y][x] = "."
            if c == "P":
                plates.add((x, y))
    goal = None if target else room.get("goal")
    start = room.get("entry") or room.get("start")

    def base_solid(c, x, y, crystal, broken, bridges, gate_open):
        if (x, y) in bridges:
            return False
        if c in "TW#S~Co" and not (c == "C"):
            return True
        if c == "R":
            return (x, y) not in broken
        if c == "x":
            return True
        if c == "A":
            return not crystal
        if c == "B":
            return crystal
        if c == "G":
            return not gate_open
        return False

    def is_water(c, x, y, bridges):
        return c == "~" and (x, y) not in bridges

    def is_ice(c):
        return c == "_"

    seen = {}
    s0 = (start, frozenset(blocks | logs), False, frozenset(), frozenset())
    q = deque([s0])
    seen[s0] = None

    def trail(s, last):
        out = [last]
        while seen[s] is not None:
            s, act = seen[s]
            out.append(act)
        return out[::-1]

    while q:
        state = q.popleft()
        kit, blk, crystal, broken, bridges = state
        if target and kit == target:
            out, s = [], state
            while seen[s] is not None:
                s, a = seen[s]
                out.append(a)
            return out[::-1]
        gate_open = bool(plates) and all(p in blk for p in plates)
        for dname, (dx, dy) in DIRS.items():
            nx, ny = kit[0] + dx, kit[1] + dy
            if not (0 <= nx < W and 0 <= ny < H):
                if goal and goal[0] == "edge" and goal[1] == dname:
                    return trail(state, ("move", dname, None))
                continue
            c = grid[ny][nx]
            act = None
            nb, ncr, nbr, nbg = set(blk), crystal, set(broken), set(bridges)
            nkit = kit
            if (nx, ny) in blk:
                mx, my = nx + dx, ny + dy
                if not (0 <= mx < W and 0 <= my < H):
                    continue
                mc = grid[my][mx]
                if (mx, my) in blk or base_solid(mc, mx, my, crystal, broken, bridges, gate_open) and not is_water(mc, mx, my, bridges):
                    continue
                is_log = (nx, ny) in blk and ract == "woods"
                if is_water(mc, mx, my, bridges):
                    if not is_log:
                        continue
                    nb.discard((nx, ny))
                    nbg.add((mx, my))
                else:
                    nb.discard((nx, ny))
                    while is_ice(mc):
                        tx, ty = mx + dx, my + dy
                        if not (0 <= tx < W and 0 <= ty < H):
                            break
                        tc = grid[ty][tx]
                        if (tx, ty) in nb or base_solid(tc, tx, ty, crystal, broken, bridges, gate_open) or is_water(tc, tx, ty, bridges):
                            break
                        mx, my, mc = tx, ty, tc
                    nb.add((mx, my))
                act = ("push", dname, kit)
            elif c == "x":
                ncr = not crystal
                act = ("pounce", dname, kit)
            elif c == "R" and (nx, ny) not in broken:
                nbr.add((nx, ny))
                act = ("pounce", dname, kit)
            elif base_solid(c, nx, ny, crystal, broken, bridges, gate_open) or is_water(c, nx, ny, bridges):
                continue
            else:
                nkit = (nx, ny)
                if c == "E" and goal == ("exit",):
                    return trail(state, ("move", dname, nkit))
                if c == "C" and not target:
                    return trail(state, ("move", dname, nkit))
                while is_ice(grid[nkit[1]][nkit[0]]):
                    tx, ty = nkit[0] + dx, nkit[1] + dy
                    if not (0 <= tx < W and 0 <= ty < H):
                        if goal and goal[0] == "edge" and goal[1] == dname:
                            return trail(state, ("move", dname, None))
                        break
                    tc = grid[ty][tx]
                    if (tx, ty) in blk or base_solid(tc, tx, ty, crystal, broken, bridges, gate_open) or is_water(tc, tx, ty, bridges):
                        break
                    nkit = (tx, ty)
                    if tc == "E" and goal == ("exit",):
                        return trail(state, ("move", dname, nkit))
                act = ("move", dname, nkit)
            s = (nkit, frozenset(nb), ncr, frozenset(nbr), frozenset(nbg))
            if s not in seen:
                seen[s] = (state, act)
                q.append(s)
    return None


# ----------------------------------------------------------------------------- emit

def cstr(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("\f", "\\f").replace("\n", "\\n") + '"'


def encode(act, rows, where):
    assert len(rows) == H and all(len(r) == W for r in rows), f"{where}: bad size"
    names = [m[0] for m in ACTS[act]["metatiles"]]
    out = []
    for r in rows:
        for ch in r:
            assert ch in LEGEND[act], f"{where}: unknown '{ch}'"
            out.append(names.index(LEGEND[act][ch]))
    return out


def main():
    ok = True
    c = ['#pragma bank 2\n#include "rooms.h"\n']
    cm = ['#pragma bank 3\n#include "rooms.h"\n']
    h = ["#ifndef ROOMS_H\n#define ROOMS_H\n#include <stdint.h>\n#include \"game.h\"\n"]
    entries = []
    sols = {}
    ncur = 0
    for i, r in enumerate(ROOMS):
        m = encode(r["act"], r["map"], r["name"])
        c.append(f"static const uint8_t room{i}_map[80] = {{{','.join(map(str, m))}}};\n")
        objs = []
        for o in r.get("objs", []):
            objs += list(o)
        if r.get("cursor"):
            cx, cy = r["cursor"]
            assert r["map"][cy][cx] in ".,:*", f"{r['name']}: cursor must sit on open ground"
            objs += [E_CURSOR, cx, cy, ncur]
            res = solve(r, target=(cx, cy))
            print(f"room {i:2} {r['name']:<16} cursor {ncur} at {cx},{cy} reachable: {res is not None}"
                  f" ({len(res) if res is not None else 0} actions)")
            ok &= res is not None
            if res is not None:
                sols[f"c{ncur}"] = res
            ncur += 1
        objs.append(255)
        c.append(f"static const uint8_t room{i}_objs[] = {{{','.join(map(str, objs))}}};\n")
        ex = r.get("exits", {})
        e = [ex.get(d, 255) for d in "NSEW"]
        sign = cstr(r["sign"]) if r.get("sign") else "0"
        intro = cstr(r["intro"]) if r.get("intro") else "0"
        nxt = r.get("next", 255)
        sx, sy = r.get("start", (255, 255))
        entries.append(f"  {{room{i}_map, room{i}_objs, {ACT_ID[r['act']]}, {{{','.join(map(str, e))}}}, {nxt}, {sx}, {sy}, {sign}, {intro}, {cstr(r['name'])}}}")
        if r.get("goal"):
            res = solve(r)
            print(f"room {i:2} {r['name']:<16} solvable: {res is not None} ({len(res) if res else 0} actions)")
            ok &= res is not None
            if res:
                sols[i] = res
    c.append("const Room rooms[] = {\n" + ",\n".join(entries) + "\n};\n")
    assert ncur <= 8, "cursor bits live in one save byte"
    h.append(f"#define ROOM_COUNT {len(ROOMS)}\n#define CURSOR_TOTAL {ncur}\n#define CURSOR_ALL {(1 << ncur) - 1}\nextern const Room rooms[];\n")
    for act, ri in ACT_START.items():
        sx, sy = ROOMS[ri]["start"]
        h.append(f"#define START_{act.upper()}_ROOM {ri}\n#define START_{act.upper()}_X {sx}\n#define START_{act.upper()}_Y {sy}\n")

    for i, m in enumerate(RTS):
        enc = encode("mountains", m["map"], m["name"])
        cm.append(f"static const uint8_t rts{i}_map[80] = {{{','.join(map(str, enc))}}};\n")
        u = []
        for t in m["units"]:
            u += list(t)
        u.append(255)
        cm.append(f"static const uint8_t rts{i}_units[] = {{{','.join(map(str, u))}}};\n")
        wv = []
        for t in m["waves"]:
            wv += list(t)
        wv.append(255)
        cm.append(f"static const uint8_t rts{i}_waves[] = {{{','.join(map(str, wv))}}};\n")
    cm.append("const Mission missions[] = {\n" + ",\n".join(
        f"  {{rts{i}_map, rts{i}_units, rts{i}_waves, {m['wood']}, {m['bridge_cost']}, {m['wall_cost']}, {m['timer']}, {cstr(m['name'])}}}"
        for i, m in enumerate(RTS)) + "\n};\n")
    h.append(f"#define MISSION_COUNT {len(RTS)}\nextern const Mission missions[];\n")
    end = encode("mountains", ENDING, "ending")
    cm.append(f"const uint8_t ending_map[80] = {{{','.join(map(str, end))}}};\n")
    h.append("extern const uint8_t ending_map[];\n#endif\n")
    with open(os.path.join(ROOT, "src", "rooms.c"), "w") as f:
        f.write("".join(c))
    with open(os.path.join(ROOT, "src", "missions.c"), "w") as f:
        f.write("".join(cm))
    with open(os.path.join(ROOT, "src", "rooms.h"), "w") as f:
        f.write("".join(h))
    import json
    os.makedirs(os.path.join(ROOT, "build"), exist_ok=True)
    with open(os.path.join(ROOT, "build", "solutions.json"), "w") as f:
        json.dump(sols, f)
    if not ok:
        sys.exit("unsolvable room")


if __name__ == "__main__":
    main()
