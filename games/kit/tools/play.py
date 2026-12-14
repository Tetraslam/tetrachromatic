#!/usr/bin/env python3
"""Headless playtest: run a ROM in PyBoy with a scripted input list and save
one montage PNG of the requested screenshots.

usage: play.py ROM OUT.png [script lines...] (or script on stdin)
script: "wait N" | "hold BTN[+BTN] N" | "tap BTN [N]" (tap, then wait N) |
        "shot" | "save FILE" | "load FILE" | "a N" (tap A N times, 90f apart)
        "catch" (line up with the room's stray cursor and pounce it) | "poke NAME VAL"
"""
import sys, io
from pyboy import PyBoy
from PIL import Image
import os
sys.path.insert(0, os.path.dirname(__file__))
from art import ACTS
FLAGS = [[m[2] for m in ACTS[a]['metatiles']] for a in ('woods', 'caves', 'mountains')]
DIRS = {'up': (0, -1), 'down': (0, 1), 'left': (-1, 0), 'right': (1, 0)}

rom, out = sys.argv[1], sys.argv[2]
lines = sys.argv[3:] or sys.stdin.read().splitlines()
pb = PyBoy(rom, window="null", cgb=True, sound_emulated=False)
SYM = {}
for l in open(rom.rsplit(".", 1)[0] + ".noi"):
    q = l.split()
    if len(q) == 3 and q[0] == "DEF":
        SYM[q[1]] = int(q[2], 16)


def rd16(name):
    a = SYM[name]
    v = pb.memory[a] | (pb.memory[a + 1] << 8)
    return v - 65536 if v >= 32768 else v


def pos():
    return rd16("_kx"), rd16("_ky")


def walk(tx, ty, limit=400):
    for _ in range(limit):
        x, y = pos()
        dx, dy = tx - x, ty - y
        if abs(dx) <= 1 and abs(dy) <= 1:
            return True
        btn = ("right" if dx > 0 else "left") if abs(dx) > 1 else ("down" if dy > 0 else "up")
        hold([btn], 1)
    return False


def path(cx, cy):
    act = pb.memory[SYM["_cur_act"]]
    cur = [pb.memory[SYM["_cur"] + i] for i in range(80)]
    x, y = pos()
    s = ((x + 8) >> 4, (y + 12) >> 4)
    prev = {s: None}
    q = [s]
    while q:
        c = q.pop(0)
        if c == (cx, cy):
            break
        for dx, dy in DIRS.values():
            n = (c[0] + dx, c[1] + dy)
            if not (0 <= n[0] < 10 and 0 <= n[1] < 8) or n in prev:
                continue
            if FLAGS[act][cur[n[1] * 10 + n[0]]] & (1 | 8):
                continue
            prev[n] = c
            q.append(n)
    if (cx, cy) not in prev:
        return None
    out, c = [], (cx, cy)
    while c:
        out.append(c)
        c = prev[c]
    return out[::-1]


def goto(cx, cy, limit=900):
    p = path(cx, cy)
    if p is None:
        return walk(cx * 16, cy * 16, limit)
    for c in p[1:]:
        if not walk(c[0] * 16, c[1] * 16):
            return False
    return True
pb.set_emulation_speed(0)
shots = []


def hold(btns, n):
    for b in btns:
        pb.button_press(b)
    pb.tick(max(1, n), False)
    for b in btns:
        pb.button_release(b)


for raw in lines:
    p = raw.split("#")[0].split()
    if not p:
        continue
    cmd = p[0]
    if cmd == "wait":
        pb.tick(int(p[1]), False)
    elif cmd == "hold":
        hold(p[1].split("+"), int(p[2]))
    elif cmd == "tap":
        hold(p[1].split("+"), 4)
        pb.tick(int(p[2]) if len(p) > 2 else 20, False)
    elif cmd == "a":
        for _ in range(int(p[1])):
            hold(["a"], 4)
            pb.tick(int(p[2]) if len(p) > 2 else 90, False)
    elif cmd == "goto":
        ok = goto(int(p[1]), int(p[2]))
        print(f"goto {p[1]},{p[2]} -> {pos()} {'ok' if ok else 'STUCK'} room {pb.memory[SYM['_room_i']]} hearts {pb.memory[SYM['_hearts']]}")
    elif cmd == "owlbot":
        base = SYM["_en"]
        room = pb.memory[SYM["_room_i"]]
        for f in range(int(p[1]) if len(p) > 1 else 3000):
            if pb.memory[SYM["_room_i"]] != room:
                print("left the room!"); break
            owl = None
            for k in range(6):
                e = [pb.memory[base + 16 * k + i] for i in range(16)]
                if e[0] == 6:
                    owl = e
            if owl is None:
                print(f"owl beaten at +{f}, hearts {pb.memory[SYM['_hearts']]}"); break
            st = owl[1]
            ox = owl[5] | (owl[6] << 8); oy = owl[7] | (owl[8] << 8)
            x, y = pos()
            if st in (7, 8):
                hold(["left" if x > 72 else "right"], 1)
            elif st == 9:
                if abs(oy - y) > 3:
                    hold(["down" if oy > y else "up"], 1)
                elif abs(ox - x) > 24:
                    hold(["right" if ox > x else "left"], 1)
                else:
                    hold(["right" if ox > x else "left"], 1)
                    hold(["a"], 2)
                    pb.tick(10, False)
            elif y < 70:
                hold(["down"], 1)
            else:
                pb.tick(1, False)
        print(f"owlbot end: hearts {pb.memory[SYM['_hearts']]} pos {pos()} room {pb.memory[SYM['_room_i']]}")
    elif cmd == "clear":
        pb.tick(30, False)
        for _ in range(12):
            if pb.memory[0xFF4A] != 96:
                break
            hold(["a"], 4)
            pb.tick(70, False)
    elif cmd == "solve":
        import json
        sols = json.load(open(os.path.join(os.path.dirname(rom), "solutions.json")))
        sol = sols[p[1]][int(p[2]) if len(p) > 2 else 0:int(p[3]) if len(p) > 3 else None]
        B = {"N": "up", "S": "down", "E": "right", "W": "left"}
        D = {"N": (0, -1), "S": (0, 1), "E": (1, 0), "W": (-1, 0)}
        def kc():
            x, y = pos(); return ((x + 8) >> 4, (y + 12) >> 4)
        def settle():
            last = None
            for _ in range(200):
                pb.tick(1, False)
                if pos() == last: break
                last = pos()
        room0 = pb.memory[SYM["_room_i"]]
        here = kc()
        act_i = pb.memory[SYM["_cur_act"]]
        for n, (kind, d, cell) in enumerate(sol):
            btn = B[d]
            mt = pb.memory[SYM["_cur"] + here[1] * 10 + here[0]]
            if not FLAGS[act_i][mt] & 4:
                walk(here[0] * 16, here[1] * 16)
            if kind == "push":
                tx, ty = cell[0] + D[d][0], cell[1] + D[d][1]
                a = SYM["_cur"] + ty * 10 + tx
                before = pb.memory[a]
                for _ in range(80):
                    hold([btn], 1)
                    if pb.memory[a] != before: break
                settle()
            elif kind == "pounce":
                hold([btn], 1); hold(["a"], 3); pb.tick(30, False)
                walk(cell[0] * 16, cell[1] * 16)
            elif cell is None:
                for _ in range(150):
                    hold([btn], 1)
                    if pb.memory[SYM["_room_i"]] != room0: break
                pb.tick(60, False)
            else:
                for _ in range(120):
                    hold([btn], 1)
                    x, y = pos()
                    if kc() == tuple(cell) and abs(x - cell[0] * 16) <= 2 and abs(y - cell[1] * 16) <= 2: break
                    if pb.memory[SYM["_room_i"]] != room0: break
                settle()
                if kc() != tuple(cell) and pb.memory[SYM["_room_i"]] == room0:
                    print(f"  step {n} {kind} {d}: expected {cell}, at {kc()} {pos()}")
                    break
                here = tuple(cell)
        print(f"solve {p[1]} done: room {pb.memory[SYM['_room_i']]} pos {pos()} hearts {pb.memory[SYM['_hearts']]}")
    elif cmd == "noen":  # clear the room's foes (stray cursors stay)
        for k in range(6):
            if pb.memory[SYM["_en"] + 16 * k] != 7:
                pb.memory[SYM["_en"] + 16 * k] = 0
    elif cmd == "trace":
        btns = [] if p[1] == "-" else p[1].split("+")
        for i in range(int(p[2])):
            hold(btns, 1) if btns else pb.tick(1, False)
            print(f"  t{i} pos {pos()} cur26 {pb.memory[SYM['_cur'] + 62]} cur46 {pb.memory[SYM['_cur'] + 64]}")
    elif cmd == "cur":
        tx, ty = int(p[1]), int(p[2])
        for _ in range(40):
            x, y = pb.memory[SYM["_ccx"]], pb.memory[SYM["_ccy"]]
            if (x, y) == (tx, ty): break
            b = "right" if tx > x else "left" if tx < x else "down" if ty > y else "up"
            hold([b], 1); pb.tick(3, False)
        if len(p) > 3: hold(["a"], 1); pb.tick(4, False)
    elif cmd == "until":
        name, val = "_" + p[1], int(p[2])
        for i in range(int(p[3]) if len(p) > 3 else 6000):
            if pb.memory[SYM[name]] >= val: break
            pb.tick(1, False)
        print(f"until {p[1]}>={val}: {pb.memory[SYM[name]]} after {i} frames")
    elif cmd == "poke":  # poke NAME VAL: write a byte global, e.g. "poke won 1" to skip a mission
        pb.memory[SYM["_" + p[1]]] = int(p[2])
    elif cmd == "mem":
        print(" ".join(f"{n}={pb.memory[SYM['_' + n]]}" for n in p[1:]))
    elif cmd == "units":
        u = SYM["_u"]
        parts = []
        for k in range(14):
            b = u + 100 * k
            if pb.memory[b]:
                parts.append(f"{k}:t{pb.memory[b]} task{pb.memory[b+1]} c({pb.memory[b+12]},{pb.memory[b+13]}) hp{pb.memory[b+5]} ko{pb.memory[b+9]}")
        print(f"wood={pb.memory[SYM['_wood']]} den={pb.memory[SYM['_den_hp']]} WY={pb.memory[0xFF4A]} " + " ".join(parts))
    elif cmd == "pick":
        for _ in range(16):
            if pb.memory[SYM["_sel"]] == int(p[1]): break
            hold(["select"], 1); pb.tick(3, False)
    elif cmd == "enemies":
        b = SYM["_en"]
        print("enemies:", [(pb.memory[b+16*k], pb.memory[b+16*k+1], pb.memory[b+16*k+5], pb.memory[b+16*k+7]) for k in range(6) if pb.memory[b+16*k]])
    elif cmd == "hunt":
        # chase the first enemy and pounce it when lined up
        b = SYM["_en"]
        for f in range(int(p[1])):
            es = [k for k in range(6) if pb.memory[b + 16 * k]]
            if not es: print(f"hunt: all clear after {f}"); break
            k = es[0]
            ex = pb.memory[b+16*k+5] | (pb.memory[b+16*k+6] << 8); ey = pb.memory[b+16*k+7] | (pb.memory[b+16*k+8] << 8)
            if ex > 32767: ex -= 65536
            if ey > 32767: ey -= 65536
            x, y = pos()
            if abs(ey - y) > 6: hold(["down" if ey > y else "up"], 1)
            elif abs(ex - x) > 28: hold(["right" if ex > x else "left"], 1)
            else: hold(["right" if ex > x else "left"], 1); hold(["a"], 2); pb.tick(12, False)
        print(f"hunt end hearts {pb.memory[SYM['_hearts']]}")
    elif cmd == "catch":
        # stalk the room's stray cursor: line up two cells away, face it, pounce
        b = SYM["_en"]
        before = pb.memory[SYM["_cursors"]]
        for attempt in range(int(p[1]) if len(p) > 1 else 6):
            ks = [k for k in range(6) if pb.memory[b + 16 * k] == 7]
            if not ks:
                break
            k = ks[0]
            pb.tick(50, False)  # let it settle if it just hopped
            ex = pb.memory[b+16*k+5] | (pb.memory[b+16*k+6] << 8); ey = pb.memory[b+16*k+7] | (pb.memory[b+16*k+8] << 8)
            cx, cy = ex >> 4, ey >> 4
            spots = []
            for dist in (2, 1):
                for d, (dx, dy) in DIRS.items():
                    pth = path(cx + dx * dist, cy + dy * dist)
                    if pth is not None:
                        spots.append((len(pth), cx + dx * dist, cy + dy * dist, {"up": "down", "down": "up", "left": "right", "right": "left"}[d]))
                if spots:
                    break
            if not spots:
                pb.tick(30, False)  # knocked somewhere odd: let things move, try again
                continue
            _, sx, sy, face = min(spots)
            goto(sx, sy)
            hold([face], 1); hold(["a"], 3); pb.tick(20, False)
        after = pb.memory[SYM["_cursors"]]
        print(f"catch: cursors {before:06b} -> {after:06b} room {pb.memory[SYM['_room_i']]}")
    elif cmd == "push":
        hold([p[1]], int(p[2]) if len(p) > 2 else 30)
    elif cmd == "pos":
        print(f"pos {pos()} room {pb.memory[SYM['_room_i']]} hearts {pb.memory[SYM['_hearts']]} frame {pb.frame_count}")
    elif cmd == "shot":
        pb.tick(1, True)
        shots.append(pb.screen.image.copy().convert("RGB"))
    elif cmd == "save":
        with open(p[1], "wb") as f:
            pb.save_state(f)
    elif cmd == "load":
        with open(p[1], "rb") as f:
            pb.load_state(f)
    else:
        sys.exit(f"bad line: {raw}")

if shots:
    cols = min(4, len(shots))
    rows = (len(shots) + cols - 1) // cols
    m = Image.new("RGB", (cols * 164, rows * 148), (255, 0, 255))
    for i, s in enumerate(shots):
        m.paste(s, ((i % cols) * 164 + 2, (i // cols) * 148 + 2))
    m = m.resize((m.width * 2, m.height * 2), Image.NEAREST)
    m.save(out)
print(f"{len(shots)} shots -> {out}; frame {pb.frame_count}")
pb.stop(save=False)
