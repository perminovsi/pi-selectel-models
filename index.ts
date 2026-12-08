import {
  anthropicMessagesApi,
  createProvider,
  envApiKeyAuth,
  isModelType,
  openAICompletionsApi,
  type Api,
  type Model,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { API_BASE_URL, ENV_VAR, PROVIDER_ID, buildModels, type Metadata } from "./catalog.ts";
import { fingerprint, readCache, writeCache, type Cache } from "./cache.ts";
import { fetchMetadata, fetchSelectel, KeyRejectedError } from "./network.ts";

const TTL_MS = 6 * 60 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;
const NOT_CONNECTED = "Selectel не подключён: выполните /login selectel или задайте SELECTEL_API_KEY.";

type State = { error?: string; warning?: string; missing: string[] };

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Не удалось обновить каталог Selectel.";
  return message.replace(/sk-[\w.-]+/g, "[redacted]").slice(0, 500);
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString("ru-RU", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

export default function (pi: ExtensionAPI) {
  const state: State = { missing: [] };
  let timer: ReturnType<typeof setInterval> | undefined;

  /** `available` is false when neither models.dev nor a cached copy can supply reasoning levels. */
  async function loadMetadata(cache: Cache, signal: AbortSignal, force: boolean): Promise<{ models: Metadata; available: boolean }> {
    const cached = cache.metadata;
    if (cached && !force && Date.now() - cached.fetchedAt < TTL_MS) return { models: cached.models, available: true };
    try {
      const result = await fetchMetadata(cached?.etag, signal);
      const models = result.metadata ?? cached?.models;
      if (!models) throw new Error("models.dev не вернул данных.");
      cache.metadata = { etag: result.etag, fetchedAt: Date.now(), models };
      await writeCache(cache);
      state.warning = undefined;
      return { models, available: true };
    } catch (error) {
      signal.throwIfAborted();
      const message = safeError(error);
      state.warning = cached
        ? `${message} Используются сохранённые reasoning-уровни.`
        : `${message} Reasoning-уровни не загружены: модели доступны без них.`;
      return cached ? { models: cached.models, available: true } : { models: {}, available: false };
    }
  }

  async function fetchModels(context: RefreshModelsContext): Promise<Model<Api>[]> {
    const credential = context.credential;
    if (credential?.type !== "api_key" || !credential.key) throw new Error("Не задан API-ключ Selectel.");
    const key = credential.key;
    const digest = fingerprint(key);
    const cache = await readCache();
    // A catalog built without reasoning metadata is not fresh, so the next start retries models.dev.
    const fresh = cache.catalog?.fingerprint === digest && cache.catalog.withMetadata && Date.now() - cache.catalog.checkedAt < TTL_MS;
    const stored = context.stored?.models.filter((model): model is Model<Api> => isModelType(model, "chat"));
    if (!context.force && fresh && stored?.length) return stored;
    try {
      const catalog = await fetchSelectel(key, context.signal);
      const metadata = await loadMetadata(cache, context.signal, context.force ?? false);
      const { models, missing } = buildModels(catalog.models, metadata.models);
      if (!models.length) throw new Error("В каталоге Selectel нет текстовых моделей; прежний список сохранён.");
      cache.catalog = { fingerprint: digest, checkedAt: Date.now(), skipped: catalog.skipped, withMetadata: metadata.available };
      await writeCache(cache);
      state.error = undefined;
      state.missing = missing;
      return models;
    } catch (error) {
      if (context.signal.aborted) throw error;
      state.error = safeError(error);
      if (error instanceof KeyRejectedError) {
        // Returning an empty list replaces the models of the previous key; throwing would keep them listed.
        state.missing = [];
        return [];
      }
      throw error;
    }
  }

  // One key serves both routes, so OpenAI-compatible and Anthropic models share one provider and one login.
  pi.registerProvider(createProvider({
    id: PROVIDER_ID,
    name: "Selectel",
    baseUrl: API_BASE_URL,
    auth: { apiKey: envApiKeyAuth("Selectel API key", [ENV_VAR]) },
    api: {
      "openai-completions": openAICompletionsApi(),
      "anthropic-messages": anthropicMessagesApi(),
    },
    models: [],
    fetchModels,
  }));

  const authOf = (ctx: ExtensionContext) => ctx.modelRegistry.getProviderAuth(PROVIDER_ID).catch(() => undefined);
  const selectelModels = (ctx: ExtensionContext) => ctx.modelRegistry.getAll().filter((model) => model.provider === PROVIDER_ID);

  async function refresh(ctx: ExtensionContext, force: boolean): Promise<string | undefined> {
    state.error = undefined;
    const result = await ctx.modelRegistry.refresh({ providers: [PROVIDER_ID], force });
    const failure = result.errors.get(PROVIDER_ID);
    // A refresh can fail without pi reporting it (a rejected key returns an empty list), so state carries the error too.
    return failure ? safeError(failure) : state.error;
  }

  /** Warns when no successful catalog update happened for a day. Without a key there is nothing to update, so no warning. */
  async function warnIfStale(ctx: ExtensionContext, failure?: string): Promise<void> {
    if (!ctx.hasUI || !(await authOf(ctx))) return;
    const cache = await readCache();
    if (cache.catalog && Date.now() - cache.catalog.checkedAt <= STALE_MS) return;
    const last = cache.catalog
      ? `Последнее успешное обновление: ${formatTime(cache.catalog.checkedAt)}.`
      : "Успешного обновления ещё не было.";
    const reason = failure ? ` Причина: ${failure}` : "";
    ctx.ui.notify(
      `Каталог моделей Selectel давно не обновлялся. ${last} Новые модели и цены могут быть неактуальны.${reason} Подробности: /selectel-models-status.`,
      "warning",
    );
  }

  pi.on("session_start", (_event, ctx) => {
    clearInterval(timer);
    timer = undefined;
    // Checked after every attempt, so a refresh that keeps failing is reported at startup and then every 6 hours.
    const run = (force: boolean) => void refresh(ctx, force)
      .catch((error: unknown) => safeError(error))
      .then((failure) => warnIfStale(ctx, failure))
      .catch(() => undefined);
    run(false);
    timer = setInterval(() => run(true), TTL_MS);
    timer.unref();
  });

  pi.on("session_shutdown", () => {
    clearInterval(timer);
    timer = undefined;
  });

  pi.registerCommand("selectel-models-update", {
    description: "Обновить каталог моделей Selectel",
    handler: async (_args, ctx) => {
      if (!(await authOf(ctx))) {
        ctx.ui.notify(NOT_CONNECTED, "warning");
        return;
      }
      const failure = await refresh(ctx, true).catch((error: unknown) => safeError(error));
      if (failure) {
        ctx.ui.notify(`Не удалось обновить каталог Selectel: ${failure}`, "error");
        return;
      }
      const { warning } = state;
      ctx.ui.notify(
        `Каталог Selectel обновлён: ${selectelModels(ctx).length} моделей.${warning ? ` ${warning}` : ""}`,
        warning ? "warning" : "info",
      );
    },
  });

  pi.registerCommand("selectel-models-status", {
    description: "Состояние каталога моделей Selectel",
    handler: async (_args, ctx) => {
      const cache = await readCache();
      const auth = await authOf(ctx);
      const models = selectelModels(ctx);
      const anthropic = models.filter((model) => model.api === "anthropic-messages").length;
      const lines = ["Каталог Selectel:"];
      lines.push(auth ? `- ключ: ${auth.source ?? "настроен"}` : `- ${NOT_CONNECTED}`);
      lines.push(`- моделей: ${models.length} (OpenAI-совместимых: ${models.length - anthropic}, Anthropic: ${anthropic})`);
      lines.push(`- каталог обновлён: ${cache.catalog ? formatTime(cache.catalog.checkedAt) : "никогда"}`);
      if (cache.metadata) lines.push(`- models.dev проверен: ${formatTime(cache.metadata.fetchedAt)}`);
      if (cache.catalog && Date.now() - cache.catalog.checkedAt > STALE_MS) {
        lines.push("Каталог давно не обновлялся. Новые модели и цены могут быть неактуальны.");
      }
      if (cache.catalog?.skipped.length) lines.push(`Пропущены записи с неполными данными: ${cache.catalog.skipped.join(", ")}.`);
      if (state.missing.length) lines.push(`Без метаданных models.dev, уровни reasoning не заданы: ${state.missing.join(", ")}.`);
      if (state.warning) lines.push(`Предупреждение: ${state.warning}`);
      if (state.error) lines.push(`Ошибка: ${state.error}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
