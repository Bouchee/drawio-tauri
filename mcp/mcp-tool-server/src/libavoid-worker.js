// The thread of libavoid-time-limit.js: routes one XML after the other.

import { parentPort } from "node:worker_threads";
import { routeXml } from "./libavoid-pass.js";

parentPort.on("message", async function(xml)
{
  parentPort.postMessage(await routeXml(xml));
});
