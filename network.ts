import { API_BASE_URL, parseCatalog, parseMetadata, type Catalog, type Metadata } from "./catalog.ts";

export const CATALOG_URL = `${API_BASE_URL}/models`;
export const METADATA_URL = "https://models.dev/api.json";
const MAX_BYTES = 32 * 1024 * 1024;

/** Selectel refused the key itself, so models listed for the previous key must be dropped. */
export class KeyRejectedError extends Error {}

async function readJson(response: Response, source: string): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_BYTES) throw new Error(`${source}: ответ слишком большой.`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${source}: некорректный JSON.`);
  }
}

export async function fetchSelectel(key: string, signal: AbortSignal): Promise<Catalog> {
  const response = await fetch(CATALOG_URL, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) {
      throw new KeyRejectedError(`Selectel отклонил ключ (HTTP ${response.status}).`);
    }
    throw new Error(`Selectel: каталог недоступен (HTTP ${response.status}).`);
  }
  return parseCatalog(await readJson(response, "Selectel"));
}

/** A 304 response carries no body, so the caller keeps its cached metadata. */
export async function fetchMetadata(
  etag: string | undefined,
  signal: AbortSignal,
): Promise<{ etag?: string; metadata?: Metadata }> {
  const response = await fetch(METADATA_URL, {
    headers: { Accept: "application/json", ...(etag ? { "If-None-Match": etag } : {}) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (response.status === 304) {
    await response.body?.cancel();
    return { etag };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`models.dev: HTTP ${response.status}.`);
  }
  return {
    etag: response.headers.get("etag") ?? undefined,
    metadata: parseMetadata(await readJson(response, "models.dev")),
  };
}
