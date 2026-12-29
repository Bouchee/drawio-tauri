// Private requests contain only drawing operations. Rust owns the MCP protocol.
import { createInterface } from "node:readline";
import { search, prepareDiagram } from "./mcp-tool-server/src/index.js";

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity }))
{
  try
  {
    const { operation, args } = JSON.parse(line);
    const notes = [];
    const result = operation === "search"
      ? { matches: await search(args.query, args.limit) }
      : { diagram: await prepareDiagram(operation, args, notes), notes };
    process.stdout.write(JSON.stringify(result) + "\n");
  }
  catch (error)
  {
    process.stdout.write(JSON.stringify({ error: String(error.message || error) }) + "\n");
  }
}
