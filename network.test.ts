import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { fetchMetadata, fetchSelectel, KeyRejectedError } from "./network.ts";

const originalFetch = globalThis.fetch;
const signal = () => new AbortController().signal;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const catalog = {
  object: "list",
  data: [{
    id: "openai/a", aliases: [], display_name: "A", created: 1, context_window: 1000, max_output: 100,
    input_modalities: ["text"], output_modalities: ["text"],
    capabilities: { reasoning: false, tool_calling: true },
    pricing: { prompt: "0.000001", completion: "0.000002" },
  }],
};

test("fetchSelectel sends the key as a bearer token and parses the catalog", async () => {
  let auth: string | null = null;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    auth = new Headers(init?.headers).get("Authorization");
    return Response.json(catalog);
  }) as typeof fetch;
  const result = await fetchSelectel("sk-test", signal());
  assert.equal(auth, "Bearer sk-test");
  assert.deepEqual(result.models.map((model) => model.id), ["openai/a"]);
});

test("fetchSelectel reports HTTP errors without leaking the key", async () => {
  globalThis.fetch = (async () => new Response("denied", { status: 401 })) as typeof fetch;
  await assert.rejects(fetchSelectel("sk-test", signal()), /HTTP 401/);
});

test("fetchSelectel marks a rejected key apart from other HTTP errors", async () => {
  for (const status of [401, 403]) {
    globalThis.fetch = (async () => new Response("denied", { status })) as typeof fetch;
    await assert.rejects(fetchSelectel("sk-test", signal()), KeyRejectedError);
  }
  globalThis.fetch = (async () => new Response("down", { status: 500 })) as typeof fetch;
  const error = await fetchSelectel("sk-test", signal()).catch((e: unknown) => e);
  assert.ok(error instanceof Error && !(error instanceof KeyRejectedError));
});

test("fetchSelectel rejects a non-JSON body", async () => {
  globalThis.fetch = (async () => new Response("not json")) as typeof fetch;
  await assert.rejects(fetchSelectel("sk-test", signal()), /некорректный JSON/);
});

test("fetchMetadata returns only the etag on 304", async () => {
  let sent: string | null = null;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent = new Headers(init?.headers).get("If-None-Match");
    return new Response(null, { status: 304 });
  }) as typeof fetch;
  const result = await fetchMetadata('"v1"', signal());
  assert.equal(sent, '"v1"');
  assert.equal(result.etag, '"v1"');
  assert.equal(result.metadata, undefined);
});

test("fetchMetadata parses models.dev and returns the new etag", async () => {
  const body = { openrouter: { models: { "a/b": { reasoning: true, reasoning_options: [{ type: "toggle" }] } } } };
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { headers: { etag: '"v2"' } })) as typeof fetch;
  const result = await fetchMetadata(undefined, signal());
  assert.equal(result.etag, '"v2"');
  assert.deepEqual(result.metadata?.["a/b"], { efforts: [], toggle: true });
});
