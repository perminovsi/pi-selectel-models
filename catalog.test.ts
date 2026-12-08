import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModels, findReasoning, parseCatalog, parseMetadata, perMillion, type Metadata } from "./catalog.ts";

function remote(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    aliases: [],
    display_name: id,
    created: 1,
    context_window: 128000,
    max_output: 8192,
    input_modalities: ["text"],
    output_modalities: ["text"],
    capabilities: { reasoning: false, tool_calling: true },
    pricing: { prompt: "0.000001", completion: "0.000002" },
    ...extra,
  };
}

const list = (data: unknown[]) => ({ object: "list", data });
const reasoning = { capabilities: { reasoning: true, tool_calling: true } };

test("perMillion converts per-token prices without float drift", () => {
  assert.equal(perMillion("0.000051516"), 51.516);
  assert.equal(perMillion("0.000001"), 1);
  assert.equal(perMillion("0.0000001"), 0.1);
  assert.equal(perMillion(0), 0);
  assert.throws(() => perMillion("bad"));
});

test("parseCatalog keeps complete models and reports incomplete text models", () => {
  const { models, skipped } = parseCatalog(list([
    remote("openai/a"),
    remote("openai/broken", { pricing: { prompt: "x" } }),
    remote("image/x", { output_modalities: ["image"] }),
  ]));
  assert.deepEqual(models.map((model) => model.id), ["openai/a", "image/x"]);
  assert.deepEqual(skipped, ["openai/broken"]);
});

test("parseCatalog rejects empty, partial and duplicate catalogs", () => {
  assert.throws(() => parseCatalog(list([])));
  assert.throws(() => parseCatalog({ ...list([remote("openai/a")]), has_more: true }));
  assert.throws(() => parseCatalog(list([remote("openai/a"), remote("openai/a")])));
});

test("buildModels keeps text models only and maps cost, limits and image input", () => {
  const { models } = buildModels(parseCatalog(list([
    remote("openai/vision", {
      input_modalities: ["text", "image", "file"],
      pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.0000001" },
    }),
    remote("image/x", { output_modalities: ["image"] }),
  ])).models, {});
  assert.deepEqual(models.map((model) => model.id), ["openai/vision"]);
  const [model] = models;
  assert.equal(model.api, "openai-completions");
  assert.equal(model.baseUrl, "https://api.selectel.ru/aig/v1");
  assert.deepEqual(model.input, ["text", "image"]);
  assert.deepEqual(model.cost, { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 });
  assert.equal(model.contextWindow, 128000);
  assert.equal(model.maxTokens, 8192);
});

test("anthropic models use the dashed alias when Selectel declares it", () => {
  const { models } = buildModels(parseCatalog(list([
    remote("anthropic/claude-sonnet-5.5", { aliases: ["claude-sonnet-5-5"] }),
    remote("anthropic/claude-fable-5.2"),
  ])).models, {});
  assert.deepEqual(models.map((model) => [model.id, model.api, model.baseUrl]), [
    ["claude-sonnet-5-5", "anthropic-messages", "https://api.selectel.ru/aig"],
    ["anthropic/claude-fable-5.2", "anthropic-messages", "https://api.selectel.ru/aig"],
  ]);
});

test("OpenAI effort levels map to pi thinking levels; none is sent as none", () => {
  const metadata: Metadata = { "openai/gpt-x": { efforts: ["none", "low", "high", "xhigh"], toggle: false } };
  const { models, missing } = buildModels(parseCatalog(list([remote("openai/gpt-x", reasoning)])).models, metadata);
  assert.deepEqual(models[0].thinkingLevelMap, {
    off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null,
  });
  assert.deepEqual(missing, []);
});

test("effort lists without none keep off available", () => {
  const metadata: Metadata = { "openai/gpt-y": { efforts: ["low", "high"], toggle: false } };
  const [model] = buildModels(parseCatalog(list([remote("openai/gpt-y", reasoning)])).models, metadata).models;
  assert.equal("off" in (model.thinkingLevelMap ?? {}), false);
});

test("anthropic effort levels enable adaptive thinking and keep off", () => {
  const metadata: Metadata = { "anthropic/claude-opus-5": { efforts: ["low", "medium", "high", "xhigh", "max"], toggle: false } };
  const [model] = buildModels(parseCatalog(list([
    remote("anthropic/claude-opus-5", { aliases: ["claude-opus-5"], ...reasoning }),
  ])).models, metadata).models;
  assert.deepEqual(model.compat, { forceAdaptiveThinking: true });
  assert.deepEqual(model.thinkingLevelMap, {
    minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
  });
});

test("toggle-only models offer off (sent as none) and high", () => {
  const metadata: Metadata = { "qwen/qwen3.6-plus": { efforts: [], toggle: true } };
  const [model] = buildModels(parseCatalog(list([remote("qwen/qwen3.6-plus", reasoning)])).models, metadata).models;
  assert.deepEqual(model.thinkingLevelMap, {
    off: "none", minimal: null, low: null, medium: null, xhigh: null, max: null,
  });
  assert.equal(model.compat, undefined);
});

test("reasoning models without models.dev metadata are reported", () => {
  const { models, missing } = buildModels(parseCatalog(list([
    remote("openai/known", reasoning),
    remote("openai/unknown", reasoning),
  ])).models, { "openai/known": { efforts: [], toggle: false } });
  assert.deepEqual(missing, ["openai/unknown"]);
  assert.equal(models.length, 2);
});

test("metadata lookup honours built-in aliases and OpenRouter suffixes", () => {
  const metadata: Metadata = { "deepseek/deepseek-v4-flash": { efforts: [], toggle: true }, "x/y": { efforts: [], toggle: false } };
  assert.equal(findReasoning("selectel/deepseek-v4-flash", metadata)?.toggle, true);
  assert.equal(findReasoning("x/y:exacto", metadata)?.toggle, false);
  assert.equal(findReasoning("missing/model", metadata), undefined);
});

test("parseMetadata reads reasoning entries from the models.dev OpenRouter section", () => {
  const index = parseMetadata({
    openrouter: {
      models: {
        "a/b": { reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high"] }] },
        "c/d": { reasoning: true, reasoning_options: [{ type: "toggle" }] },
        "e/f": { reasoning: false },
      },
    },
  });
  assert.deepEqual(index["a/b"], { efforts: ["low", "high"], toggle: false });
  assert.deepEqual(index["c/d"], { efforts: [], toggle: true });
  assert.equal(index["e/f"], undefined);
  assert.throws(() => parseMetadata({ anthropic: { models: {} } }));
});
