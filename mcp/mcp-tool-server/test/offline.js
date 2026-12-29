// The Rust host sends both open and create requests to this drawing entry point.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { prepareDiagram } from "../src/index.js";

process.env.DRAWIO_ROUTING_PATH = fileURLToPath(new URL("../vendor/libavoid/libavoid-routing.js", import.meta.url));

export async function saved(content, options)
{
  const notes = [];
  const diagram = await prepareDiagram("xml", { content, ...options }, notes);

  assert.deepEqual(notes, []);
  return diagram;
}
