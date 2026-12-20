import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareDiagram, prepareXml } from "../src/index.js";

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
    '<mxCell id="declined" value="Abgelehnt" style="edgeStyle=orthogonalEdgeStyle;html=1;" edge="1" parent="1" ' +
    'source="ok" target="cancel"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
  const opened = await prepareXml(xml, {}, []);
  assert.match(opened, /<mxCell id="ok"[^>]*><mxGeometry x="220" /);
  assert.match(opened, /<mxCell id="cancel"[^>]*><mxGeometry x="460" /);
  assert.match(opened, /<mxCell id="declined" value="Abgelehnt" style="[^"]*verticalAlign=bottom;/);
  assert.match(await prepareXml(xml.replace('x="400"', 'x="600"'), {}, []), /id="cancel"[^>]*><mxGeometry x="600"/);
  process.env.DRAWIO_ELK_PATH = fileURLToPath(new URL("../../../drawio/src/main/webapp/js/elk/drawio-elk.min.js", import.meta.url));
  const elk = await prepareXml(xml, {postLayout:"elk"}, []);
  assert.match(elk, /id="cancel"[^>]*><mxGeometry [^>]*width="140"/);
});
