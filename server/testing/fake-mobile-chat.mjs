import { appendFileSync } from "node:fs";
import { join } from "node:path";

const original = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const host = new URL(url instanceof Request ? url.url : url).hostname;
  if (host !== "api.telegram.org" && host !== "graph.facebook.com") return original(url, init);
  const body = JSON.parse(init.body);
  delete body.secret_token;
  appendFileSync(join(process.env.OMB_DATA_DIR, "mobile-sends.jsonl"), JSON.stringify(body) + "\n");
  return Response.json(host === "api.telegram.org" ? { ok: true } : { messages: [{ id: "fixture" }] });
};
