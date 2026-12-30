import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { saved } from "./offline.js";
import { SAVED, geometries, plain, relabeled } from "./fixtures/saved-diagrams.js";

// A saved diagram that is sent to a tool again keeps its shapes and waypoints
// where they are, also where the label of a line has no room between two
// shapes: only a newly drawn diagram gets its gaps widened (the repository's
// AGENTS.md, "Diagrams that were output keep their drawing"). The geometries are
// compared as they are written. What becomes of files from an earlier
// release is in existing-diagrams.test.js.

const fixture = JSON.parse(readFileSync(new URL("fixtures/existing-diagrams.json", import.meta.url), "utf-8"));
const LONG = "sent on to the warehouse in the next town";

// Edges as a model writes them today
function marked(xml)
{
  return xml.replace(/edgeStyle=orthogonalEdgeStyle;/g, "edgeStyle=orthogonalEdgeStyle;edgeVersion=1;");
}

SAVED.forEach(function(d)
{
  test("a saved diagram sent again keeps its shapes and waypoints: " + d.name, async function()
  {
    const before = geometries(d.xml);

    assert.ok(before.length >= 4, "the geometries are found");

    const again = await saved(d.xml);

    assert.deepEqual(geometries(again), before);
    assert.deepEqual(geometries(await saved(again)), before, "and once more");
  });

  test("a saved page sent separately keeps its shapes and waypoints: " + d.name, async function()
  {
    const page = plain(d.xml).match(/<mxGraphModel\b[^]*?<\/mxGraphModel>/)[0];

    assert.deepEqual(geometries(await saved(page)), geometries(page));
  });
});

// Without this the tests above would pass as well with diagrams whose labels
// have room.
test("the same diagrams drawn today get room for their labels", async function()
{
  for (const d of SAVED)
  {
    const xml = marked(plain(d.xml));

    assert.notDeepEqual(geometries(await saved(xml)), geometries(xml), d.name);
  }
});

test("a new edge on a saved page leaves the page as it is", async function()
{
  const d = SAVED[0];
  const edge = '<mxCell id="new" value="' + LONG + '" style="edgeStyle=orthogonalEdgeStyle;html=1;edgeVersion=1;" edge="1" ' +
    'parent="1" source="b" target="c"><mxGeometry relative="1" as="geometry"/></mxCell>';
  const after = geometries(await saved(d.xml.replace("</root>", edge + "</root>")));

  assert.deepEqual(after.slice(0, -1), geometries(d.xml));
  assert.match(after[after.length - 1], /^new: /);
});

test("lines libavoid has drawn keep their waypoints when they are routed again", async function()
{
  const d = SAVED.find(function(saved) { return saved.name === "lines libavoid has drawn"; });

  assert.deepEqual(geometries(await saved(d.xml, { routing: "libavoid" })), geometries(d.xml));
});

// What a tool saved today, with labels that were changed since
fixture.diagrams.forEach(function(d)
{
  test("a longer label moves nothing in a file saved today: " + d.name, async function()
  {
    for (const options of [{}, { routing: "libavoid" }])
    {
      const file = relabeled(await saved(marked(d.xml), options), LONG);

      assert.ok(file.includes(LONG));
      assert.deepEqual(geometries(await saved(file)), geometries(file), JSON.stringify(options));
    }
  });
});
