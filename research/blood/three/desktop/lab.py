import json
import os
import re
import shutil
import subprocess as sp
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path as P

base = P.cwd()
mode = sys.argv[1]
if mode not in ("exercise", "memory", "recovery", "wheel"):
    sys.exit("Unknown test")
root = (
    P(tempfile.mkdtemp(dir=base, prefix="run-"))
    if mode != "recovery"
    else P(sys.argv[5]).resolve()
)
assert root.parent == base and root.name.startswith("run-")

print(root, flush=True)
apps = dict(zip(["Blood", "Tauri", "Electron"], sys.argv[2:5], strict=True))


def procs():
    return {
        int(a): (int(b), c)
        for a, b, c in (
            l.split(None, 2)
            for l in sp.check_output(["ps", "-axo", "pid=,ppid=,comm="], text=True)
            .strip()
            .splitlines()
        )
    }


def readmem(proc, orig):
    cur = procs()
    ids = {proc.pid}
    for _ in range(3):
        ids.update(k for k, (p, _) in cur.items() if p in ids)
    ids.update(
        k
        for k, (p, name) in cur.items()
        if k not in orig and "WebKit." in name and p == 1
    )
    stats = []
    for k in sorted(ids):
        r = sp.run(
            ["footprint", "-p", str(k), "-f", "bytes"],
            capture_output=True,
            check=True,
            text=True,
            timeout=10,
        )
        size = re.search(r"phys_footprint:\s+(\d+) B", r.stdout)
        stats.append((k, cur[k][1].split("/")[-1], int(size[1]) if size else None))
    return stats


def snap(tag):
    sp.run(["./snap", win, str(d / (tag + ".png"))], check=True, timeout=10)


def keys(*seq):
    sp.run(
        [
            "./wheel" if mode in ("wheel", "recovery") else "./actions",
            str(p.pid),
            *seq,
        ],
        check=True,
    )
    time.sleep(0.45)


def count():
    return len(ET.parse(file).findall('.//mxCell[@vertex="1"]'))


if any(
    name.endswith(("/draw.io", "/drawio-tauri", "/DrawBlood"))
    for pid, (q, name) in procs().items()
):
    sys.exit("Close existing test apps first.")

if mode == "exercise":
    for e, exe in apps.items():
        d = root / e
        d.mkdir()
        file = d / "Grid.drawio"
        file.write_text(
            '<mxfile><diagram name="Demo" id="p1"><mxGraphModel grid="1" gridSize="10" page="1" pageWidth="850" pageHeight="1100"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="三版对照" vertex="1" parent="1"><mxGeometry x="160" y="140" width="140" height="50" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>'
        )
        for i in [0, 1]:
            orig = procs()
            with (d / f"{i}.log").open("wb") as log:
                p = sp.Popen(
                    [exe, file],
                    stdout=log,
                    stderr=log,
                    env=dict(os.environ, HOME=str(d), CFFIXED_USER_HOME=str(d)),
                )
            try:
                win = sp.check_output(
                    ["./duplicate", str(p.pid), "wait"], text=True
                ).strip()
                time.sleep(3)
                print(e, p.pid, win, i, flush=True)
                snap("loaded" + str(i))
                if i == 1:
                    continue
                mem = readmem(p, orig)
                print("mem", mem, flush=True)
                (d / "mem.json").write_text(json.dumps(mem))
                sp.run(
                    ["./dump", str(p.pid)], stdout=(d / "menus").open("wb"), check=True
                )
                keys("up")
                snap("wheel")
                keys("down")
                snap("back")
                keys("track")
                snap("pixel")
                keys("a", "d", "z", "s")
                time.sleep(0.65)
                print("undo", count(), flush=True)
                assert count() == 1
                keys("redo", "s")
                time.sleep(0.8)
                print("redo", count(), flush=True)
                assert count() == 2
                keys("p")
                time.sleep(0.6)
                snap("print")
                keys("esc")
                keys("a", "d")
                time.sleep(6)
                print("drafts", [x.name for x in d.glob(".*")], count(), flush=True)
                snap("edited")

            finally:
                if p.poll() is None:
                    p.kill()
                p.wait()
                time.sleep(0.75)

if mode == "recovery":
    for e, exe in apps.items():
        d = root / e
        file = d / "Grid.drawio"
        if count() != 2:
            continue
        with (d / "restore.log").open("wb") as log:
            p = sp.Popen(
                [exe, file],
                stdout=log,
                stderr=log,
                env=dict(os.environ, HOME=str(d), CFFIXED_USER_HOME=str(d)),
            )
        try:
            win = sp.check_output(
                ["./duplicate", str(p.pid), "wait"], text=True
            ).strip()
            time.sleep(3)
            snap("before-restore")
            assert list(d.glob(".*dtmp"))
            frame = json.loads(sp.check_output(["./actions", str(p.pid), "windows"]))[
                0
            ]["kCGWindowBounds"]
            assert (frame["Width"], frame["Height"]) == (
                1200,
                832 if e == "Blood" else 800,
            )
            keys("click", "840", "661" if e == "Blood" else "644")
            time.sleep(0.8)
            snap("restored")
            keys("s")
            time.sleep(1)
            print(e, count(), flush=True)
            assert count() == 4
            keys("up")
            snap("zoomed")
            keys("down")
            snap("reset")
            keys("track")
            snap("scrolled")

        finally:
            if p.poll() is None:
                p.kill()
            p.wait()

if mode == "wheel":
    for e, exe in apps.items():
        d = root / e
        d.mkdir()
        file = d / "Wheel.drawio"
        shutil.copy(P(__file__).with_name("Memory.drawio"), file)
        with (d / "events.log").open("wb") as log:
            p = sp.Popen(
                [exe, file],
                stdout=log,
                stderr=log,
                env=dict(os.environ, HOME=str(d), CFFIXED_USER_HOME=str(d)),
            )
        try:
            win = sp.check_output(
                ["./duplicate", str(p.pid), "wait"], text=True
            ).strip()
            time.sleep(3)
            snap("before")
            for i, op in enumerate(["up", "up", "down", "down", "track", "ctrl"]):
                keys(op)
                snap(str(i) + op)
            print(e, "events done", flush=True)

        finally:
            if p.poll() is None:
                p.kill()
            p.wait()

if mode == "memory":
    assert not any(
        name.endswith(("/draw.io", "/drawio-tauri", "/DrawBlood"))
        for pid, (q, name) in procs().items()
    )
    for i, order in enumerate(
        [
            ["Blood", "Tauri", "Electron"],
            ["Electron", "Blood", "Tauri"],
            ["Tauri", "Electron", "Blood"],
        ]
    ):
        for e in order:
            d = root / f"{e}-{i}"
            d.mkdir()
            file = d / "Memory.drawio"
            shutil.copy(P(__file__).with_name("Memory.drawio"), file)
            start = time.monotonic()
            orig = procs()
            with (d / "memory.log").open("wb") as log:
                p = sp.Popen(
                    [apps[e], file],
                    env=dict(os.environ, HOME=str(d), CFFIXED_USER_HOME=str(d)),
                    stdout=log,
                    stderr=log,
                )
            try:
                win = sp.check_output(
                    ["./duplicate", str(p.pid), "wait"], text=True
                ).strip()
                elapsed = round(1000 * (time.monotonic() - start))
                time.sleep(4)
                mem = readmem(p, orig)
                print(
                    e,
                    elapsed,
                    mem,
                    round(sum((v or 0) for _, _, v in mem) / 1048576, 1),
                    flush=True,
                )
                (d / "mem.json").write_text(
                    json.dumps({"engine": e, "window_ms": elapsed, "processes": mem})
                )
            finally:
                if p.poll() is None:
                    p.terminate()
                try:
                    p.wait(timeout=3)
                except sp.TimeoutExpired:
                    p.kill()
                    p.wait()
                time.sleep(0.6)
