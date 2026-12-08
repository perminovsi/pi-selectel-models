import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { buildModels, parseCatalog, type Metadata } from "./catalog.ts";

const remote = (id: string) => ({
  id, aliases: [], display_name: id, created: 1, context_window: 128000, max_output: 8192,
  input_modalities: ["text"], output_modalities: ["text"],
  capabilities: { reasoning: true, tool_calling: true },
  pricing: { prompt: "0.000001", completion: "0.000002" },
});

function modelWith(id: string, metadata: Metadata) {
  const [model] = buildModels(parseCatalog({ object: "list", data: [remote(id)] }).models, metadata).models;
  return model;
}

/**
 * Sends one request through pi-ai's OpenAI-compatible stream to a local server and returns the JSON body
 * it received. The server answers 400, so the stream ends at once; only the request matters here.
 */
async function sentBody(model: ReturnType<typeof modelWith>, reasoning?: "high"): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      bodies.push(JSON.parse(raw));
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "test" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const local = { ...model, baseUrl: `http://127.0.0.1:${port}/v1` };
    const context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };
    const stream = openAICompletionsApi().streamSimple(local as never, context as never, { apiKey: "test", reasoning });
    for await (const _event of stream) { /* only the request matters */ }
  } finally {
    server.closeAllConnections();
    server.close();
  }
  assert.equal(bodies.length, 1, "exactly one request reached the server");
  return bodies[0];
}

test("thinking off on an effort model sends none, never off", async () => {
  const model = modelWith("openai/gpt-x", { "openai/gpt-x": { efforts: ["none", "low", "high"], toggle: false } });
  assert.equal((await sentBody(model)).reasoning_effort, "none");
  assert.equal((await sentBody(model, "high")).reasoning_effort, "high");
});

test("thinking off on a toggle-only model sends none, because omitting it leaves reasoning on", async () => {
  const model = modelWith("qwen/qwen-t", { "qwen/qwen-t": { efforts: [], toggle: true } });
  assert.equal((await sentBody(model)).reasoning_effort, "none");
  assert.equal((await sentBody(model, "high")).reasoning_effort, "high");
});
