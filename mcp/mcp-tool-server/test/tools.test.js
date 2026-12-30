import { convertSource } from "../../shared/convert/index.js";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareDiagram, prepareXml, search } from "../src/index.js";

test("CSV and Mermaid transformations", async function()
{
  assert.match(await prepareDiagram("csv", {content:"name\nAlpha\nBeta"}, []), /<mxGraphModel[^]*Alpha[^]*Beta/);
  const content = "flowchart LR\nA-->B";
  assert.equal(await prepareDiagram("mermaid", {content}, []), content);
  assert.match(await prepareDiagram("mermaid", {content, postLayout:"elk"}, []), /elk/i);
});

const xml = '<mxGraphModel adaptiveColors="auto"><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
  '<mxCell id="a" value="Start" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="b" value="End" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">' +
  '<mxGeometry x="40" y="200" width="120" height="60" as="geometry"/></mxCell>' +
  '<mxCell id="e" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" source="a" target="b"/>' +
  "</root></mxGraphModel>";

test("expanded pages get repairs and icon resolution", async function()
{
  const icon = xml.replace("rounded=1;whiteSpace=wrap;html=1;", "icon=aws lambda;");
  const file = '<mxfile><diagram id="p1" name="Expanded">' + icon + "</diagram></mxfile>";
  const result = await prepareXml(file, {}, []);
  assert.match(result, /resIcon=mxgraph\.aws4\.lambda;/);
  assert.match(result, /<mxCell id="e"[^>]*>\s*<mxGeometry relative="1" as="geometry"/);
});
function cell(id, style, x, y, w, h)
{
  return '<mxCell id="' + id + '" value="' + id + '" style="' + style + '" vertex="1" parent="1">' +
    '<mxGeometry x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
}
test("open_drawio_xml leaves room for the labels between shapes the model placed", async function()
{
  // Grid columns 180 px apart: a 20 px edge for "Abgelehnt", about 63 px wide.
  const xml = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    cell("ok", "rhombus;whiteSpace=wrap;html=1;", 220, 40, 160, 90) +
    cell("cancel", "rounded=1;whiteSpace=wrap;html=1;", 400, 55, 140, 60) +
    '<mxCell id="declined" value="Abgelehnt" style="edgeStyle=orthogonalEdgeStyle;edgeVersion=1;html=1;" edge="1" parent="1" ' +
    'source="ok" target="cancel"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
  const opened = await prepareXml(xml, {}, []);
  assert.match(opened, /<mxCell id="ok"[^>]*><mxGeometry x="220" /);
  assert.match(opened, /<mxCell id="cancel"[^>]*><mxGeometry x="460" /);
  assert.match(opened, /<mxCell id="declined" value="Abgelehnt" style="[^"]*verticalAlign=bottom;/);
  assert.match(await prepareXml(xml.replace('x="400"', 'x="600"'), {}, []), /id="cancel"[^>]*><mxGeometry x="600"/);
  process.env.DRAWIO_ELK_PATH = fileURLToPath(new URL("../../../drawio/src/main/webapp/js/elk/drawio-elk.min.js", import.meta.url));
  const elk = await prepareXml(xml, {postLayout:"elk"}, []);
  assert.match(elk, /id="cancel"[^>]*><mxGeometry [^>]*width="140"/);
  const bars = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    cell("a", "rounded=1;whiteSpace=wrap;html=1;", 40, 40, 140, 60) +
    cell("b", "rounded=1;whiteSpace=wrap;html=1;", 200, 40, 140, 60) +
    cell("bar", "rounded=1;whiteSpace=wrap;html=1;", 40, 160, 300, 40) +
    '<mxCell id="declined" value="Abgelehnt" style="edgeVersion=1;html=1;" edge="1" parent="1" ' +
    'source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
  assert.match(await prepareXml(bars, {}, []), /id="bar"[^>]*><mxGeometry [^>]*width="360"/);
  assert.match(await prepareXml(bars, {postLayout:"elk"}, []), /id="bar"[^>]*><mxGeometry [^>]*width="300"/);
});

test("shared converters preserve diagram families, link ids and CSV headers", async function()
{
  const usecase = await convertSource("plantuml", "@startuml\n:User:-->(Login: Account)\n@enduml");
  assert.equal(usecase.type, "usecase");
  const flow = await convertSource("mermaid", "flowchart LR\n A e1@-->|go| B\n B e2@~~~ C\n e1@{ animate: true }\n e2@{ curve: linear }");
  assert.equal(flow.stats.nodes, 3);
  assert.doesNotMatch(flow.xml, /value="e[12]"/);
  const csv = "name\nAlpha\nBeta";
  assert.equal((await convertSource("csv", "\uFEFF" + csv)).xml, (await convertSource("csv", csv)).xml);
  await assert.rejects(search({}, 1), /query/);
  await assert.rejects(search("arrow", -1), /limit/);
});

test("Mermaid keeps icon-only labels and removes rendered prefixes from text", async function()
{
  const { xml } = await convertSource("mermaid", "flowchart LR\nA[fa:fa-car Car] --> B[fa:fa-bus]");
  assert.match(xml, /value="Car"/);
  assert.match(xml, /value="fa:fa-bus"/);
});

test("PlantUML keeps different markers on the two ends", async function()
{
  const { xml } = await convertSource("plantuml", "@startuml\nAlice x->o Bob: Hi\n@enduml");
  assert.match(xml, /startArrow=cross;/);
  assert.match(xml, /endArrow=oval;/);
});

test("CSV connector ids avoid existing row ids", async function()
{
  const content = '# identity: id\n# label: %name%\n# layout: none\n# connect: {"from":"uplink","to":"id","label":"uplink"}\n' +
    'id,name,uplink\nedge1,A,edge1_\nedge1_,B,c\nc,C,\n';
  const result = await prepareDiagram("csv", { content }, []);

  assert.match(result, /<mxCell id="edge1__"[^>]*source="edge1" target="edge1_"/);
  assert.match(result, /<mxCell id="edge2"[^>]*source="edge1_" target="c"/);
});

test("a PlantUML title without a receiver stays a title", async function()
{
  const { xml } = await convertSource("plantuml", "@startuml\nA -> B : m\ntitle -x (draft copy)\n@enduml");

  assert.match(xml, /-x \(draft copy\)/);
});
