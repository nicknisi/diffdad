import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PrSnapshot } from './types.ts';

const CACHE_SCHEMA_VERSION = 'v1';

export type CacheKind = 'review' | 'story' | 'recap';

/** Deterministic fingerprint of PR metadata + parsed hunk hashes for cache invalidation. */
export function computeSnapshotMetaHash(snapshot: PrSnapshot): string {
  const hunkHashes = snapshot.files.map((f) => `${f.file}:${f.hunks.map((h) => h.contentHash).join(',')}`);
  const payload = JSON.stringify({
    title: snapshot.pr.title,
    body: snapshot.pr.body,
    base: snapshot.pr.base,
    hunks: hunkHashes,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'default';
}

/**
 * Content-addressed on-disk cache keyed by `(owner/repo#number, headSha, metaHash, modelKey, kind)`.
 * Corrupt or missing entries return null cleanly so generation can recompute safely.
 */
export class ReviewDiskCache {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  #entryPath(snapshot: PrSnapshot, kind: CacheKind, modelKey: string): string {
    const prSeg = sanitizeSegment(`${snapshot.pr.owner}_${snapshot.pr.repo}_${snapshot.pr.number}`);
    const metaHash = computeSnapshotMetaHash(snapshot);
    const keyHash = createHash('sha256')
      .update(`${CACHE_SCHEMA_VERSION}|${snapshot.pr.headSha}|${metaHash}|${modelKey}|${kind}`)
      .digest('hex')
      .slice(0, 20);
    return join(this.#dir, prSeg, `${kind}-${keyHash}.json`);
  }

  async get<T>(snapshot: PrSnapshot, kind: CacheKind, modelKey: string): Promise<T | null> {
    const filePath = this.#entryPath(snapshot, kind, modelKey);
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { readonly version?: string; readonly value?: T };
      if (parsed.version !== CACHE_SCHEMA_VERSION || parsed.value === undefined) return null;
      return parsed.value;
    } catch {
      return null;
    }
  }

  async set<T>(snapshot: PrSnapshot, kind: CacheKind, modelKey: string, value: T): Promise<void> {
    const filePath = this.#entryPath(snapshot, kind, modelKey);
    const dirPath = filePath.slice(0, filePath.lastIndexOf('/'));
    await mkdir(dirPath, { recursive: true });
    const payload = JSON.stringify(
      {
        version: CACHE_SCHEMA_VERSION,
        cachedAt: new Date().toISOString(),
        headSha: snapshot.pr.headSha,
        modelKey,
        value,
      },
      null,
      2,
    );
    await writeFile(filePath, `${payload}\n`, 'utf8');
  }
}
