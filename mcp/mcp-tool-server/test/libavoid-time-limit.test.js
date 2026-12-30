import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareDiagram } from "../src/index.js";
import { routeXml } from "../src/libavoid-pass.js";
import { ROUTING_LIMIT } from "../src/libavoid-time-limit.js";
import { saved } from "./offline.js";

function box(id, x, y)
{
  return '<mxCell id="' + id + '" style="html=1;" vertex="1" parent="1"><mxGeometry x="' + x + '" y="' + y +
    '" width="100" height="40" as="geometry"/></mxCell>';
}

function line(id, source, target)
{
  return '<mxCell id="' + id + '" style="defaultLabelBackgroundColor=page;" edge="1" parent="1" source="' + source +
    '" target="' + target + '"><mxGeometry relative="1" as="geometry"/></mxCell>';
}

function model(cells)
{
  return '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + "</root></mxGraphModel>";
}

test("routing times out without blocking other drawing operations", { timeout: 20000 }, async function(t)
{
  let cells = "";

  // 50 lines: above that the core leaves out the step that takes so long here
  // (maxUnifyingEdges), and 80 are routed in no time
  for (let i = 0; i < 25; i++)
  {
    cells += box("s" + i, 0, i * 60) + box("t" + i, 400, i * 60);
  }

  for (let i = 0; i < 50; i++)
  {
    const row = Math.floor(i / 2);

    cells += line("e" + i, "s" + row, "t" + ((row * 7 + (i % 2) * 3) % 25));
  }

  const original = ROUTING_LIMIT.ms;

  t.after(function()
  {
    ROUTING_LIMIT.ms = original;
  });
  ROUTING_LIMIT.ms = 3000;

  const notes = [];
  let ended = false;
  const dense = prepareDiagram("xml", { content: model(cells), routing: "libavoid" }, notes).then(function(result)
  {
    ended = true;
    return result;
  });

  await new Promise(function(resolve)
  {
    setTimeout(resolve, 1000);
  });
  const other = await prepareDiagram("csv", { content: "name\nAlpha\nBeta" }, []);

  assert.match(other, /Alpha[^]*Beta/);
  assert.equal(ended, false, "the drawing module answers while it routes");

  const result = await dense;

  assert.match(notes.join(" "), /libavoid routing did not finish \(it took longer than 3 s\)/);
  assert.doesNotMatch(result, /libavoidRouting|as="points"/);

  // The next diagrams have a new thread, the same for all of them, with the
  // routes of routeXml
  const plain = model(box("a", 0, 0) + box("b", 300, 200) + box("c", 150, 80) + line("e", "a", "b"));
  const points = /<Array as="points">[\s\S]*?<\/Array>/;
  const expected = (await routeXml(plain)).match(points)[0];

  for (let i = 0; i < 3; i++)
  {
    const next = await saved(plain, { routing: "libavoid" });

    assert.equal(next.match(points)[0], expected);
  }
});
