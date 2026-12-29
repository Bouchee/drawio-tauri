// Tauri drawing operations, derived from jgraph/drawio-mcp.
// Rust owns the MCP transport, document paths and application launch.
import { routeXmlInTime } from "./libavoid-time-limit.js";
import { createEdgeVersions } from "../../shared/edge-version.js";
import { layoutXml } from "./elk-pass.js";
import { loadShapeIndex } from "./shape-index.js";
import { buildTagMap, searchShapes } from "../../shared/shape-search.js";
import { repairDiagramXml, leakedArguments } from "../../shared/repair-xml.js";
import { normalizeDiagram } from "../../shared/normalize-model.js";
import { makeRoomForArrows } from "../../shared/edge-end-room.js";
import { snapWaypoints } from "../../shared/edge-waypoints.js";
import { fitEdgeLabels, addLabelPerimeters, makeRoomForEdgeLabels } from "../../shared/label-perimeter.js";
import * as mermaidElk from "../../shared/mermaid-elk.js";

// Only these drawing options may be recovered from stray model output.
const XML_OPTION_VALUES = { postLayout: ["elk"], direction: ["vertical", "horizontal"], routing: ["libavoid"] };

const edgeVersions = createEdgeVersions();
let shapes;
let icons;

export async function search(query, limit = 10)
{
  if (typeof query !== "string" || !query.trim()) throw new Error("Expected a shape query");
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("limit must be an integer from 1 to 50");
  if (!shapes)
  {
    const index = loadShapeIndex();
    shapes = { index, tags: buildTagMap(index) };
  }
  return searchShapes(shapes.index, shapes.tags, query, limit);
}

export async function prepareXml(content, args, notes)
{

  // The XML passes to run: the arguments, plus any the model wrote into the
  // XML string instead of passing them (see leakedArguments).
  const xmlOptions =
  {
    postLayout: args?.postLayout,
    direction: args?.direction,
    routing: args?.routing,
  };

  // Fix the mechanical slips first, so that the normalizer and the passes
  // get XML they can parse — text around the diagram, `<` or a stray `&` in
  // attribute values, a layer that is its own parent. Byte-identical on a
  // well-formed diagram.
  try
  {
    const repaired = repairDiagramXml(content);
    const leaked = leakedArguments(repaired.trailing, XML_OPTION_VALUES);

    content = repaired.xml;

    for (const key of Object.keys(leaked))
    {
      if (xmlOptions[key] == null)
      {
        xmlOptions[key] = leaked[key];
      }
    }
  }
  catch (error)
  {
    console.error("[repair] skipped: " +
      (error instanceof Error ? error.message : String(error)));
  }

  // Icons by name. `icon=aws lambda` in a vertex style becomes the style of
  // the official icon, before the passes below treat it like any icon. A
  // name that matches nothing stays and gets a note.
  if (/(^|[;"'\s])icon\s*=/i.test(content))
  {
    try
    {
      if (!icons)
      {
        const { createIconResolver } = await import("../../shared/icon-resolver.js");
        const { ICON_TABLE, ICON_DATA } = await import("../../shared/icon-table.js");
        icons = createIconResolver(ICON_TABLE, ICON_DATA);
      }
      const resolved = icons.applyToXml(content);

      content = resolved.xml;

      for (const u of resolved.unresolved)
      {
        notes.push("NOTE: icon=" + u.name + (u.id != null ? " (cell " + u.id + ")" : "") +
          " matched no icon" + (u.container ?
            " for a container: only AWS groups (icon=aws vpc, aws private subnet, aws account, aws region, …) " +
            "can hold other shapes; style other containers yourself" :
            ": name the provider and the service as the provider calls it (icon=aws lambda, " +
            "icon=azure functions, icon=gcp pub sub, icon=kubernetes pod), or call search_shapes and use its style") +
          ". It is saved as a plain rectangle.");
      }
    }
    catch (error)
    {
      console.error("[icons] skipped: " +
        (error instanceof Error ? error.message : String(error)));
    }
  }

  // Repair the model before any pass sees it — edges to the nearest common
  // ancestor of their terminals (LLM XML parks them on the layer, which
  // renders fine but lays out wrong, jgraph/drawio-mcp#64), a geometry for
  // edges written without one (they don't render at all), and containers
  // grown around children they would clip. Same repairs as the desktop CLI's
  // --normalize, and doing them here keeps the layout itself free of
  // hierarchy side effects. Never throws: the normalizer leaves a page it
  // can't parse exactly as it was.
  try
  {
    content = normalizeDiagram(content).xml;
    if (xmlOptions.postLayout !== "elk")
    {
      content = makeRoomForEdgeLabels(content).xml;
    }
    content = snapWaypoints(content).xml;
    if (xmlOptions.postLayout !== "elk")
    {
      content = makeRoomForArrows(content).xml;
    }
    content = fitEdgeLabels(addLabelPerimeters(content).xml).xml;
  }
  catch (error)
  {
    // Structurally the diagram is still what the LLM sent - use it.
    console.error("[normalize] skipped: " +
      (error instanceof Error ? error.message : String(error)));
  }

  // Optional server-side passes. ELK places the vertices, libavoid only
  // re-routes the edges — the two are alternatives, but running both is
  // harmless (ELK first, then the router over its positions).
  if (xmlOptions.postLayout === "elk")
  {
    try
    {
      content = await layoutXml(content, { direction: xmlOptions.direction });
    }
    catch (error)
    {
      const reason = error instanceof Error ? error.message : String(error);

      throw new Error("the ELK layout pass could not run (" + reason + "), so no file was " +
        "written. Retry, or place the cells yourself and leave out postLayout.");
    }
  }

  if (xmlOptions.routing === "libavoid")
  {
    const routed = await routeXmlInTime(content);
    content = routed.xml;
    if (routed.failed != null)
    {
      notes.push("NOTE: the libavoid routing did not finish (" + routed.failed + "); the diagram " +
        "was prepared with the edges as you wrote them.");
    }
  }

  // A saved diagram must keep its routes when sent through the worker again.
  return edgeVersions.take(content).xml;
}

export async function prepareDiagram(type, args, notes)
{
  let content = args.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("Expected diagram content");
  if (type === "xml") return prepareXml(content, args, notes);
  if (type === "csv")
  {
    const { convertSource } = await import("../../shared/convert/index.js");
    const result = await convertSource("csv", content);
    if (!result.xml) throw new Error(result.error || result.reason || "Unsupported CSV. Use draw.io XML.");
    notes.push(...(result.warnings || []));
    return result.xml;
  }
  if (type !== "mermaid") throw new Error("Unknown drawing operation");
  if (args.postLayout === "elk")
  {
    if (mermaidElk.isFlowchartSource(content)) content = mermaidElk.withElkLayout(content);
    else notes.push("NOTE: postLayout only applies to Mermaid flowcharts.");
  }
  return content;
}
