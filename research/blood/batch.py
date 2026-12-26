"""Compare a reused Tauri WebView to one fresh process per diagram."""

import re
import statistics
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path

root = Path(tempfile.mkdtemp(prefix="drawio-batch-"))


def svg(file):
    text = file.read_text()
    key = ET.fromstring(text).get("id", "")
    return (
        text.replace(key, "ge-svg-ID")
        if re.fullmatch(r"ge-svg-[-_a-zA-Z0-9]+", key)
        else text
    )


def run(out, files):
    start = time.monotonic()
    subprocess.run(
        [sys.argv[1], "-x", "--timeout", "8", "-f", "svg", "-o", out, *files],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    return round(1000 * (time.monotonic() - start), 2)


files = []
single = {}
for i in range(10):
    p = root / f"file-{i}.drawio"
    attr = 'background="#f0d0d0"' if i % 2 == 0 else ""
    p.write_text(
        f'<mxGraphModel {attr}><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="图纸-{i}" vertex="1" parent="1"><mxGeometry width="{140 + i * 10}" height="50" as="geometry"/></mxCell></root></mxGraphModel>'
    )
    files.append(p)
    out = p.with_suffix(".svg")
    run(out, [p])
    single[p] = svg(out)
    assert f"图纸-{i}" in single[p]

samples = []
for k in range(7):
    out = root / f"out{k}"
    samples.append(run(out, files))
    assert len(list(out.glob("*.svg"))) == len(files)
    for p in files:
        candidate = svg(out / p.with_suffix(".svg").name)
        if candidate != single[p]:
            print("diff:", p.name, out)
            sys.exit(1)
print(
    "10 diagrams match",
    samples,
    "median excluding warmup",
    statistics.median(samples[1:]),
)
