import base64
import os
import pathlib
import subprocess as sp
import sys
import tempfile
import time
import urllib.parse
import xml.etree.ElementTree as ET
import zlib

P = pathlib.Path
apps = dict(zip(["Blood", "Tauri", "Electron"], sys.argv[1:], strict=True))


def vertices(p):
    doc = ET.parse(p)
    page = doc.find("diagram")
    if page is not None and len(page) == 0 and page.text:
        doc = ET.fromstring(
            urllib.parse.unquote(
                zlib.decompress(base64.b64decode(page.text), -15).decode()
            )
        )
    return [
        (cell.get("value"), cell.find("mxGeometry").get("x"))
        for cell in doc.findall('.//mxCell[@vertex="1"]')
    ]


root = P(tempfile.mkdtemp(prefix="ui-"))
print(root)
for engine in ["Electron", "Tauri", "Blood"]:
    d = root / engine
    d.mkdir()
    file = d / "中文 测试.drawio"
    file.write_text(
        '<mxfile><diagram name="三版对比" id="compare"><mxGraphModel grid="1" gridSize="10" page="1" pageWidth="850" pageHeight="1100"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="三版对照" vertex="1" parent="1"><mxGeometry x="160" y="140" width="140" height="50" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>'
    )
    for i in range(2):
        start = time.monotonic()
        args = [apps[engine], str(file)]
        env = dict(os.environ, HOME=str(d), CFFIXED_USER_HOME=str(d))

        with (d / f"{i}.log").open("wb") as log:
            p = sp.Popen(args, env=env, stdout=log, stderr=log)

        def query(action, pid=p.pid):
            return sp.check_output(
                ["./duplicate", str(pid), action], text=True
            ).strip()

        try:
            win = query("wait")
            ms = round(1000 * (time.monotonic() - start))
            time.sleep(2.8)
            print(engine, i, ms, "window", win, query("title"))
            if "中文 测试" not in query("title"):
                raise RuntimeError("not a fixture window")
            sp.run(
                ["./snap", win, str(d / f"{i}.png")],
                timeout=6,
                check=True,
                stderr=sp.DEVNULL,
            )
            query("edit")
            time.sleep(2)
            print("saved", vertices(file))
            assert sorted(vertices(file)) == [
                ("三版对照", x)
                for x in (["160", "170"] if i == 0 else ["160", "170", "170", "180"])
            ]
        except Exception as ex:
            raise RuntimeError(engine) from ex
        finally:
            if p.poll() is None:
                p.terminate()
                try:
                    p.wait(timeout=3)
                except sp.TimeoutExpired:
                    p.kill()
                    p.wait()
            time.sleep(0.5)
