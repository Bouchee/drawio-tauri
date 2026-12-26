"""Run in a directory containing dist/. Only creates synthetic diagrams."""

import itertools
import json
import re
import statistics
import subprocess as sp
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from html import escape
from pathlib import Path

blood, control, rust = map(Path, sys.argv[1:4])
engines = {"blood": blood, "rust": control, "tauri": rust}
tmp = Path(tempfile.mkdtemp(prefix="compare-"))
print(tmp)


def graph(label, count=1, attrs=""):
    cells = "".join(
        f'<mxCell id="{i + 2}" value="{escape(label)}-{i}" vertex="1" parent="1"><mxGeometry x="{(i % 20) * 160}" y="{(i // 20) * 64}" width="140" height="50" as="geometry"/></mxCell>'
        for i in range(count)
    )
    return f'<mxGraphModel {attrs}><root><mxCell id="0"/><mxCell id="1" parent="0"/>{cells}</root></mxGraphModel>'


def normalized(p):
    data = p.read_bytes()
    root = ET.fromstring(data)
    assert root.tag == "{http://www.w3.org/2000/svg}svg"
    key = root.get("id", "")
    if re.fullmatch("ge-svg-[-_a-zA-Z0-9]+", key):
        data = data.replace(key.encode(), b"ge-svg-ID")
    return data


def run(engine, src, dst):
    cmd = (
        [engines[engine], src, dst]
        if engine != "tauri"
        else [rust, "-x", "--timeout", "8", "-o", dst, src]
    )
    t = time.monotonic()
    r = sp.run(cmd, check=False, capture_output=True, timeout=15)
    ms = (time.monotonic() - t) * 1000
    if r.returncode:
        print(engine, r.returncode, r.stderr.decode(errors="replace")[-140:])
    return r.returncode, ms


inputs = {
    "中文 空格": graph("中文 & ABC"),
    "multi": f'<mxfile><diagram id="a" name="One">{graph("FIRST")}</diagram><diagram id="b" name="Two">{graph("SECOND")}</diagram></mxfile>',
    "large": graph("node", 400),
    "colored": graph("blue", attrs='background="#4488ff"'),
    "broken": "<mxGraphModel><root>",
    "empty": "",
    "invalid-utf8": b"\xff\xfeXYZ",
}
for name, xml in inputs.items():
    src = tmp / (name + ".drawio")
    src.write_bytes(xml if isinstance(xml, bytes) else xml.encode())
    results = []
    for engine in engines:
        dst = tmp / (name + "-" + engine + ".svg")
        code, _ = run(engine, src, dst)
        assert (code == 0) == dst.exists(), (dst, code)
        results.append(normalized(dst) if dst.exists() else None)
    print(
        name,
        ["failure" if x is None else len(x) for x in results],
        "equal",
        len(set(results)) == 1,
    )
    assert len(set(results)) == 1 and (results[0] is None) == (
        name in ("broken", "empty", "invalid-utf8")
    )
    if name == "multi" and results[0]:
        assert b"FIRST" in results[0] and b"SECOND" not in results[0]
    if name == "中文 空格" and results[0]:
        assert "中文".encode() in results[0]
timing = {}
for name in ["中文 空格", "large"]:
    samples = {engine: [] for engine in engines}
    orders = list(itertools.permutations(engines))
    for i, order in enumerate([tuple(engines)] + orders * 3):
        for engine in order:
            dst = tmp / f"{name}-{engine}-{i}.svg"
            code, ms = run(engine, tmp / (name + ".drawio"), dst)
            assert not code and normalized(dst) == normalized(
                tmp / (name + "-tauri.svg")
            )
            if i:
                samples[engine].append(round(ms, 2))
    timing[name] = samples
    for engine, values in samples.items():
        print(name, engine, "median ms", round(statistics.median(values), 1))
(tmp / "times.json").write_text(json.dumps(timing, indent=2, ensure_ascii=False) + "\n")
