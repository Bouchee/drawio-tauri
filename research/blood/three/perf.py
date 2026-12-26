import itertools
import json
import os
import statistics
import subprocess as sp
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path

root = Path(tempfile.mkdtemp(prefix="svg-three-"))
print(root)
engines = dict(zip(["Blood", "Tauri", "Electron"], sys.argv[1:], strict=True))


def render(engine, src, out):
    args = [engines[engine]]
    args += (
        [src, out] if engine == "Blood" else ["-x", "--timeout", "8", "-o", out, src]
    )
    t = time.monotonic()
    p = sp.run(
        args,
        env=dict(os.environ, LC_ALL="C"),
        capture_output=True,
        timeout=15,
        check=False,
    )
    elapsed = round(1000 * (time.monotonic() - t), 2)
    if p.returncode or not out.exists():
        print("fail", engine, src.name, p.returncode, out.exists(), p.stderr[-85:])
        return None
    svg = ET.parse(out).getroot()
    assert svg.tag.endswith("}svg")
    text = "".join(svg.itertext())
    return elapsed, svg.get("width"), svg.get("height"), text


records = {}
for n in (1, 400):
    cells = "".join(
        f'<mxCell id="{i + 2}" value="图形-{i}!" vertex="1" parent="1"><mxGeometry x="{i % 20 * 160}" y="{i // 20 * 64}" width="140" height="50" as="geometry"/></mxCell>'
        for i in range(n)
    )
    src = root / f"中文 测试{n}.drawio"
    src.write_text(
        '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>'
        + cells
        + "</root></mxGraphModel>"
    )
    records[n] = {e: [] for e in engines}
    for i, order in enumerate(
        [tuple(engines)] + list(itertools.permutations(engines)) * 2
    ):
        for e in order:
            result = render(e, src, root / f"{e}-{n}-{i}.svg")
            assert result
            elapsed, w, h, text = result
            if not i:
                print(n, e, w, h, text[-30:])
            assert (w, h) == (("142px", "52px") if n == 1 else ("3182px", "1268px"))
            assert all(f"图形-{k}!" in text for k in range(n))
            if i:
                records[n][e].append(elapsed)
    print(n, {e: statistics.median(v) for e, v in records[n].items()})
    (root / "timing.json").write_text(json.dumps(records, indent=2))
for n in records:

    def normalize(p):
        key = ET.parse(p).getroot().get("id")
        assert key and key.startswith("ge-svg-")
        return p.read_bytes().replace(key.encode(), b"ge-svg-ID")

    expected = normalize(root / f"Electron-{n}-0.svg")
    for svg in root.glob(f"*-{n}-*.svg"):
        assert normalize(svg) == expected, svg
