import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { PROVIDER_ID } from "./catalog.ts";
import { fingerprint, writeCache } from "./cache.ts";
import plugin from "./index.ts";

const CATALOG = {
  object: "list",
  data: [{
    id: "openai/gpt-x", aliases: [], display_name: "GPT X", created: 1,
    context_window: 128000, max_output: 8192,
    input_modalities: ["text"], output_modalities: ["text"],
    capabilities: { reasoning: true, tool_calling: true },
    pricing: { prompt: "0.000001", completion: "0.000002" },
  }],
};
const METADATA = {
  openrouter: {
    models: { "openai/gpt-x": { reasoning: true, reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }] } },
  },
};

/** What the fake network does; each test sets the mode it needs. */
const net = {
  metadataUp: true,
  catalogStatus: 200,
  rejectedKeys: new Set<string>(),
  selectelCalls: 0,
  metadataCalls: 0,
};

const originalFetch = globalThis.fetch;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "selectel-index-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  Object.assign(net, { metadataUp: true, catalogStatus: 200, selectelCalls: 0, metadataCalls: 0 });
  net.rejectedKeys.clear();
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("models.dev")) {
      net.metadataCalls++;
      return net.metadataUp ? Response.json(METADATA) : new Response("down", { status: 503 });
    }
    net.selectelCalls++;
    const key = (new Headers(init?.headers).get("Authorization") ?? "").replace(/^Bearer /, "");
    if (net.rejectedKeys.has(key)) return new Response("denied", { status: 401 });
    if (net.catalogStatus !== 200) return new Response("down", { status: net.catalogStatus });
    return Response.json(CATALOG);
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.PI_CODING_AGENT_DIR;
  await rm(dir, { recursive: true, force: true });
});

/** The parts of pi's model registry the provider uses: the persisted store and publish(). */
type Store = { current?: { models: unknown[]; checkedAt: number } };

function refreshContext(store: Store, key: string, force = false) {
  return {
    credential: { type: "api_key", key },
    stored: store.current ? structuredClone(store.current) : undefined,
    publish: async (publication: { persist?: { models: unknown[]; checkedAt: number } | null; update?: () => void }) => {
      if (publication.persist !== undefined) store.current = publication.persist ?? undefined;
      publication.update?.();
      return true;
    },
    allowNetwork: true,
    force,
    signal: new AbortController().signal,
    baseUrl: undefined,
  };
}

/** Loads the plugin the way pi does at startup: a new instance has no in-memory state. */
function start() {
  let provider: any;
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  const handlers = new Map<string, (event: unknown, ctx: any) => void>();
  plugin({
    registerProvider: (p: unknown) => { provider = p; },
    registerCommand: (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, command.handler);
    },
    on: (name: string, handler: (event: unknown, ctx: any) => void) => { handlers.set(name, handler); },
  } as any);
  return { provider: () => provider, commands, handlers };
}

/** Waits for the background refresh that session_start starts without awaiting it. */
async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("a models.dev outage on the first start is retried on the next start", async () => {
  const store: Store = {};
  net.metadataUp = false;
  const first = start();
  await first.provider().refreshModels(refreshContext(store, "sk-a"));
  assert.equal(first.provider().getModels()[0].thinkingLevelMap, undefined);

  net.metadataUp = true;
  const restarted = start();
  await restarted.provider().refreshModels(refreshContext(store, "sk-a"));
  assert.equal(net.selectelCalls, 2, "the catalog is fetched again instead of staying fresh without reasoning levels");
  assert.equal(restarted.provider().getModels()[0].thinkingLevelMap?.off, "none");
});

test("a complete catalog stays cached across restarts", async () => {
  const store: Store = {};
  await start().provider().refreshModels(refreshContext(store, "sk-a"));
  const restarted = start();
  await restarted.provider().refreshModels(refreshContext(store, "sk-a"));
  assert.equal(net.selectelCalls, 1);
  assert.equal(net.metadataCalls, 1);
  assert.equal(restarted.provider().getModels()[0].thinkingLevelMap?.off, "none");
});

test("a rejected key drops the models of the previous key", async () => {
  const store: Store = {};
  const app = start();
  await app.provider().refreshModels(refreshContext(store, "sk-a"));
  assert.equal(app.provider().getModels().length, 1);

  net.rejectedKeys.add("sk-b");
  await app.provider().refreshModels(refreshContext(store, "sk-b"));
  assert.deepEqual(app.provider().getModels(), []);
});

test("a server error keeps the previous models", async () => {
  const store: Store = {};
  const app = start();
  await app.provider().refreshModels(refreshContext(store, "sk-a", true));

  net.catalogStatus = 500;
  await assert.rejects(app.provider().refreshModels(refreshContext(store, "sk-a", true)), /HTTP 500/);
  assert.equal(app.provider().getModels().length, 1);
});

test("the update command reports a rejected key", async () => {
  const store: Store = {};
  const app = start();
  await app.provider().refreshModels(refreshContext(store, "sk-a"));

  net.rejectedKeys.add("sk-b");
  const notes: { message: string; level: string }[] = [];
  const ctx = {
    modelRegistry: {
      getProviderAuth: async () => ({ source: "SELECTEL_API_KEY" }),
      getAll: () => app.provider().getModels(),
      refresh: async (options: { force?: boolean }) => {
        const errors = new Map<string, Error>();
        try {
          await app.provider().refreshModels(refreshContext(store, "sk-b", options.force));
        } catch (error) {
          errors.set(PROVIDER_ID, error as Error);
        }
        return { aborted: false, errors };
      },
    },
    ui: { notify: (message: string, level: string) => notes.push({ message, level }) },
  };
  await app.commands.get("selectel-models-update")!("", ctx);

  const last = notes.at(-1);
  assert.equal(last?.level, "error");
  assert.match(last?.message ?? "", /отклонил ключ/);
  assert.deepEqual(app.provider().getModels(), []);
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** The session_start context: a registry that refreshes the provider, and a UI that records notifications. */
function sessionContext(app: ReturnType<typeof start>, store: Store, key: string) {
  const notes: { message: string; level: string }[] = [];
  const ctx = {
    hasUI: true,
    refreshes: 0,
    notes,
    modelRegistry: {
      getProviderAuth: async () => ({ source: "SELECTEL_API_KEY" }),
      getAll: () => app.provider().getModels(),
      refresh: async (options: { force?: boolean }) => {
        const errors = new Map<string, Error>();
        try {
          await app.provider().refreshModels(refreshContext(store, key, options.force));
        } catch (error) {
          errors.set(PROVIDER_ID, error as Error);
        }
        ctx.refreshes++;
        return { aborted: false, errors };
      },
    },
    ui: { notify: (message: string, level: string) => notes.push({ message, level }) },
  };
  return ctx;
}

test("startup warns when the catalog has not been updated for a day", async () => {
  const store: Store = {};
  await writeCache({
    catalog: { fingerprint: fingerprint("sk-a"), checkedAt: Date.now() - 2 * DAY_MS, skipped: [], withMetadata: true },
  });
  net.catalogStatus = 500;
  const app = start();
  const ctx = sessionContext(app, store, "sk-a");
  app.handlers.get("session_start")!({}, ctx);
  await until(() => ctx.notes.length > 0);

  assert.equal(ctx.notes.length, 1);
  assert.equal(ctx.notes[0].level, "warning");
  assert.match(ctx.notes[0].message, /давно не обновлялся/);
  assert.match(ctx.notes[0].message, /HTTP 500/);
  app.handlers.get("session_shutdown")!({}, {});
});

test("startup warns when the catalog was never updated", async () => {
  const store: Store = {};
  net.catalogStatus = 500;
  const app = start();
  const ctx = sessionContext(app, store, "sk-a");
  app.handlers.get("session_start")!({}, ctx);
  await until(() => ctx.notes.length > 0);

  assert.match(ctx.notes[0]?.message ?? "", /Успешного обновления ещё не было/);
  app.handlers.get("session_shutdown")!({}, {});
});

test("startup stays silent when the catalog is fresh", async () => {
  const store: Store = {};
  await writeCache({
    catalog: { fingerprint: fingerprint("sk-a"), checkedAt: Date.now() - DAY_MS / 2, skipped: [], withMetadata: true },
  });
  const app = start();
  const ctx = sessionContext(app, store, "sk-a");
  app.handlers.get("session_start")!({}, ctx);
  await until(() => ctx.refreshes > 0);

  assert.equal(ctx.refreshes, 1);
  assert.deepEqual(ctx.notes, []);
  app.handlers.get("session_shutdown")!({}, {});
});
