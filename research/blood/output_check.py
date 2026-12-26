"""Exercise concurrent document edits with throwaway CLI outputs only."""

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(tempfile.mkdtemp(prefix="drawio-edit-"))
source = root / "test.drawio"
source.write_text(
    '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="Example" vertex="1" parent="1"><mxGeometry width="100" height="40" as="geometry"/></mxCell></root></mxGraphModel>'
)
failures = []
for mode in ["replace", "edit", "same-length", "unchanged"]:
    dst = root / (mode + ".svg")
    dst.write_text("original")
    original = dst.stat().st_ino
    p = subprocess.Popen(
        [sys.argv[1], "-x", "--timeout", "8", "-o", dst, source],
        env=dict(os.environ, DRAWIO_PROFILE="1"),
        stderr=subprocess.PIPE,
        text=True,
    )
    changed = False
    for line in p.stderr:
        if re.match(r"^@\d+ read$", line.strip()):
            if mode == "replace":
                other = root / "other.svg"
                other.write_text("independent edit")
                other.replace(dst)
            elif mode == "edit":
                dst.write_text("independent edit")
            elif mode == "same-length":
                dst.write_text("modified")
            print(mode, "same inode at edit", dst.stat().st_ino == original)
            changed = True
        if "changed during export" in line:
            print(line.strip())
    status = p.wait(timeout=12)
    assert changed
    expected = "modified" if mode == "same-length" else "independent edit"
    if mode == "unchanged":
        assert status == 0 and "<svg" in dst.read_text()
    elif status == 0 or dst.read_text() != expected:
        failures.append(mode)
    print(mode, "exit", status, "contents", dst.read_text()[:18])
if failures:
    sys.exit("Output edits lost: " + ", ".join(failures))
