import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { record, type Metadata } from "./catalog.ts";

export type Cache = {
  metadata?: { etag?: string; fetchedAt: number; models: Metadata };
  /** Only a hash of the key is stored, so a changed key never reuses another account's freshness. */
  catalog?: { fingerprint: string; checkedAt: number; skipped: string[]; withMetadata: boolean };
};

function cachePath(): string {
  return join(getAgentDir(), "selectel-models", "cache.json");
}

export function fingerprint(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export async function readCache(): Promise<Cache> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(cachePath(), "utf8"));
  } catch {
    return {};
  }
  if (!record(data)) return {};
  const cache: Cache = {};
  const metadata = data.metadata;
  if (record(metadata) && typeof metadata.fetchedAt === "number" && record(metadata.models)) {
    cache.metadata = {
      etag: typeof metadata.etag === "string" ? metadata.etag : undefined,
      fetchedAt: metadata.fetchedAt,
      models: metadata.models as Metadata,
    };
  }
  const catalog = data.catalog;
  if (record(catalog) && typeof catalog.fingerprint === "string" && typeof catalog.checkedAt === "number") {
    const skipped = Array.isArray(catalog.skipped) ? catalog.skipped.filter((id): id is string => typeof id === "string") : [];
    cache.catalog = {
      fingerprint: catalog.fingerprint,
      checkedAt: catalog.checkedAt,
      skipped,
      withMetadata: catalog.withMetadata === true,
    };
  }
  return cache;
}

/** The cache only saves downloads, so a failed write must not fail the refresh. */
export async function writeCache(cache: Cache): Promise<void> {
  const path = cachePath();
  try {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(cache));
    await rename(temp, path);
  } catch {
    /* The next refresh downloads the data again. */
  }
}
