import type { Api, Model, ThinkingLevelMap } from "@earendil-works/pi-ai/compat";

export const PROVIDER_ID = "selectel";
export const ENV_VAR = "SELECTEL_API_KEY";
/** OpenAI-compatible routes live under this base. */
export const API_BASE_URL = "https://api.selectel.ru/aig/v1";
/** The Anthropic SDK appends /v1/messages itself, so this base omits /v1. */
export const ANTHROPIC_BASE_URL = "https://api.selectel.ru/aig";

/** models.dev reasoning controls for one OpenRouter model. */
export type Reasoning = { efforts: string[]; toggle: boolean };
export type Metadata = Record<string, Reasoning>;

export type Cost = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type RemoteModel = {
  id: string;
  aliases: string[];
  name: string;
  contextWindow: number | null;
  maxOutput: number | null;
  inputModalities: string[];
  outputModalities: string[];
  reasoning: boolean;
  cost: Cost;
};
export type Catalog = { models: RemoteModel[]; skipped: string[] };

/** Selectel IDs whose models.dev entry is named differently. */
const METADATA_ALIASES: Record<string, string> = {
  "reka/reka-edge": "rekaai/reka-edge",
  "sakana/namazu": "sakana/sakana-namazu",
  "selectel/deepseek-v4-flash": "deepseek/deepseek-v4-flash",
  "selectel/glm-5.3-flash": "z-ai/glm-5.3-flash",
  "selectel/qwen3.8-27b": "qwen/qwen3.8-27b",
};

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** A toggle-only model offers just "off" and "high"; the other levels are hidden. */
const TOGGLE_HIDDEN = ["minimal", "low", "medium", "xhigh", "max"] as const;

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Converts a per-token price into a price per million tokens without float drift. */
export function perMillion(value: unknown): number {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) throw new Error("Selectel вернул некорректную цену.");
  const fraction = match[2] ?? "";
  const price = Number(`${match[1]}${fraction}e${Number(match[3] ?? 0) + 6 - fraction.length}`);
  if (!Number.isFinite(price) || price < 0) throw new Error("Selectel вернул некорректную цену.");
  return price;
}

function costOf(pricing: Record<string, unknown>): Cost | undefined {
  const optional = (key: string) => (pricing[key] === undefined ? 0 : perMillion(pricing[key]));
  try {
    return {
      input: perMillion(pricing.prompt),
      output: perMillion(pricing.completion),
      cacheRead: optional("input_cache_read"),
      cacheWrite: optional("input_cache_write"),
    };
  } catch {
    return undefined;
  }
}

function normalize(value: unknown): RemoteModel | undefined {
  if (!record(value)) return undefined;
  const { id, display_name: name, aliases, input_modalities: inputModalities, output_modalities: outputModalities } = value;
  if (typeof id !== "string" || !id || /[#\s]/.test(id)) return undefined;
  if (typeof name !== "string" || !name || !strings(aliases) || !strings(inputModalities) || !strings(outputModalities)) return undefined;
  const capabilities = value.capabilities;
  if (!record(capabilities) || typeof capabilities.reasoning !== "boolean" || typeof capabilities.tool_calling !== "boolean") return undefined;
  const pricing = value.pricing;
  if (!record(pricing)) return undefined;
  const limit = (n: unknown) => n === null || (Number.isSafeInteger(n) && Number(n) > 0);
  if (!limit(value.context_window) || !limit(value.max_output)) return undefined;
  const contextWindow = value.context_window === null ? null : Number(value.context_window);
  const maxOutput = value.max_output === null ? null : Number(value.max_output);
  if (outputModalities.includes("text") && (contextWindow === null || maxOutput === null)) return undefined;
  const cost = costOf(pricing);
  if (!cost) return undefined;
  return { id, aliases, name, contextWindow, maxOutput, inputModalities, outputModalities, reasoning: capabilities.reasoning, cost };
}

/** An incomplete text model is reported as skipped; one incomplete model never blocks the rest. */
export function parseCatalog(payload: unknown): Catalog {
  const data = record(payload) && payload.object === "list" && Array.isArray(payload.data) ? payload.data : undefined;
  if (!data?.length) throw new Error("Selectel вернул пустой или некорректный каталог моделей.");
  if (record(payload) && (payload.has_more || payload.next || payload.next_page)) {
    throw new Error("Selectel вернул неполный каталог моделей.");
  }
  const ids = new Set<string>();
  const models: RemoteModel[] = [];
  const skipped: string[] = [];
  for (const value of data) {
    const model = normalize(value);
    if (!model) {
      if (record(value) && Array.isArray(value.output_modalities) && value.output_modalities.includes("text")) {
        skipped.push(typeof value.id === "string" ? value.id : "(без ID)");
      }
      continue;
    }
    if (ids.has(model.id)) throw new Error("Selectel вернул повторяющиеся ID моделей.");
    ids.add(model.id);
    models.push(model);
  }
  return { models, skipped };
}

export function parseMetadata(payload: unknown): Metadata {
  const openrouter = record(payload) ? payload.openrouter : undefined;
  const models = record(openrouter) ? openrouter.models : undefined;
  if (!record(models)) throw new Error("models.dev вернул данные без моделей OpenRouter.");
  const result: Metadata = {};
  for (const [id, model] of Object.entries(models)) {
    if (!record(model) || model.reasoning !== true) continue;
    const efforts = new Set<string>();
    let toggle = false;
    const options: unknown[] = Array.isArray(model.reasoning_options) ? model.reasoning_options : [];
    for (const option of options) {
      if (!record(option)) continue;
      if (option.type === "toggle") toggle = true;
      if (option.type === "effort" && Array.isArray(option.values)) {
        for (const value of option.values) if (typeof value === "string") efforts.add(value);
      }
    }
    result[id] = { efforts: [...efforts], toggle };
  }
  return result;
}

export function findReasoning(id: string, metadata: Metadata): Reasoning | undefined {
  const lookup = Object.hasOwn(METADATA_ALIASES, id) ? METADATA_ALIASES[id] : id;
  for (const key of [lookup, lookup.replace(/:(?:exacto|extended)$/, "")]) {
    if (Object.hasOwn(metadata, key)) return metadata[key];
  }
  return undefined;
}

/**
 * pi sends `thinkingLevelMap.off` as `reasoning_effort` on every request made with thinking off, so it must be set.
 * Live checks against Selectel: "none" and "off" both switch reasoning off, and omitting the field leaves toggle-only
 * models reasoning by default (100+ extra tokens per request). So "none" is sent for both kinds of model, matching
 * models.dev and pi's built-in OpenAI-style models. Anthropic keeps the default "off" behaviour.
 */
function thinkingLevelMap(reasoning: Reasoning | undefined, anthropic: boolean): ThinkingLevelMap | undefined {
  if (!reasoning) return undefined;
  const map: ThinkingLevelMap = {};
  if (reasoning.efforts.length) {
    for (const level of LEVELS) map[level] = reasoning.efforts.includes(level) ? level : null;
    if (!anthropic && reasoning.efforts.includes("none")) map.off = "none";
  } else if (reasoning.toggle) {
    for (const level of TOGGLE_HIDDEN) map[level] = null;
    if (!anthropic) map.off = "none";
  } else {
    return undefined;
  }
  return map;
}

export function buildModels(
  remote: readonly RemoteModel[],
  metadata: Metadata,
): { models: Model<Api>[]; missing: string[] } {
  const ids = new Set<string>();
  const models: Model<Api>[] = [];
  const missing: string[] = [];
  for (const item of remote) {
    if (!item.outputModalities.includes("text") || item.contextWindow === null || item.maxOutput === null) continue;
    const anthropic = item.id.startsWith("anthropic/");
    const dashed = anthropic ? item.id.slice("anthropic/".length).replaceAll(".", "-") : "";
    const id = dashed && item.aliases.includes(dashed) ? dashed : item.id;
    if (ids.has(id)) throw new Error("Алиасы Selectel дали повторяющиеся ID моделей.");
    ids.add(id);
    const reasoning = item.reasoning ? findReasoning(item.id, metadata) : undefined;
    if (item.reasoning && !reasoning) missing.push(item.id);
    const input: ("text" | "image")[] = item.inputModalities.includes("image") ? ["text", "image"] : ["text"];
    const common = {
      id,
      name: item.name,
      provider: PROVIDER_ID,
      reasoning: item.reasoning,
      thinkingLevelMap: thinkingLevelMap(reasoning, anthropic),
      input,
      cost: item.cost,
      contextWindow: item.contextWindow,
      maxTokens: item.maxOutput,
    };
    models.push(anthropic
      ? {
        ...common,
        api: "anthropic-messages",
        baseUrl: ANTHROPIC_BASE_URL,
        ...(reasoning?.efforts.length ? { compat: { forceAdaptiveThinking: true } } : {}),
      }
      : { ...common, api: "openai-completions", baseUrl: API_BASE_URL });
  }
  return { models, missing };
}
