/**
 * Deterministic PR reading-effort estimation separated from blast-radius risk.
 *
 * Pure Node >= 22 ESM with zero third-party or Bun dependencies.
 */

import { normalizePath } from './hash.ts';
import type { DiffFile } from './types.ts';

export type EffortLevel = 'quick' | 'light' | 'medium' | 'heavy';

export type EffortFileKind = 'generated' | 'test' | 'doc' | 'code';

export interface AreaEffort {
  readonly area: string;
  readonly lines: number;
}

export interface EffortSummary {
  readonly minutes: number;
  readonly level: EffortLevel;
  readonly codeLines: number;
  readonly testLines: number;
  readonly docLines: number;
  readonly generatedLines: number;
  readonly noiseLines: number;
  readonly totalLines: number;
  readonly areas: readonly AreaEffort[];
}

const GENERIC_CONTAINER_DIRS = new Set([
  'src',
  'packages',
  'apps',
  'crates',
  'lib',
  'libs',
  'services',
  'modules',
  'internal',
  'cmd',
  'pkg',
]);

const GENERATED_FILE_RE =
  /(?:(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock|uv\.lock|Pipfile\.lock|flake\.lock)$|(?:^|\/)(?:dist|build|vendor|generated|__snapshots__)\/|\.snap$|\.min\.(?:js|css)$|\.pb\.go$|(?:^|\/)[^/]+[._]generated\.[^/]+$)/i;

const TEST_FILE_RE =
  /(?:(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|fixtures?|__mocks__)\/|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+$|_test\.[^/]+$|Tests?\.[^/]+$)/i;

const DOC_FILE_RE =
  /(?:\.(?:md|mdx|txt|rst|adoc|asciidoc)$|(?:^|\/)docs?\/|(?:^|\/)(?:README|CHANGELOG|CHANGES|LICENSE|CONTRIBUTING|AUTHORS|NOTICE)(?:\.[^/]+)?$)/i;

/**
 * Extract the first meaningful folder segment of a file path, skipping generic
 * container directories (`src`, `packages`, `apps`, etc.). Falls back to the
 * last directory segment or `'root'` for top-level files.
 */
export function areaOfPath(path: string): string {
  const clean = normalizePath(path).replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  const dirs = parts.slice(0, -1);
  for (const dir of dirs) {
    if (!GENERIC_CONTAINER_DIRS.has(dir.toLowerCase())) {
      return dir;
    }
  }
  return dirs[dirs.length - 1] ?? 'root';
}

/** Classify a file path into `'generated' | 'test' | 'doc' | 'code'` for effort weighting. */
export function classifyEffortFile(path: string): EffortFileKind {
  const clean = normalizePath(path).replace(/\\/g, '/').replace(/^\.\//, '');
  if (GENERATED_FILE_RE.test(clean)) return 'generated';
  if (TEST_FILE_RE.test(clean)) return 'test';
  if (DOC_FILE_RE.test(clean)) return 'doc';
  return 'code';
}

function levelFromMinutes(minutes: number): EffortLevel {
  if (minutes < 10) return 'quick';
  if (minutes < 30) return 'light';
  if (minutes < 60) return 'medium';
  return 'heavy';
}

/**
 * Compute reading effort across parsed diff files.
 *
 * Weights:
 * - generated & noise lines: 0x
 * - code lines: 1x (plus 3 min context-switch overhead per extra area beyond the first)
 * - test lines: 1/3x
 * - doc lines: 1/5x
 * Base pace: 400 weighted lines/hour.
 */
export function computeEffort(
  files: readonly DiffFile[],
  noiseLinesByFile?: ReadonlyMap<string, number>,
): EffortSummary {
  let codeLines = 0;
  let testLines = 0;
  let docLines = 0;
  let generatedLines = 0;
  let noiseLines = 0;
  let totalLines = 0;
  const areaMap = new Map<string, number>();

  for (const file of files) {
    let fileChurn = 0;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === 'add' || line.type === 'remove') fileChurn += 1;
      }
    }
    totalLines += fileChurn;
    if (fileChurn === 0) continue;

    const norm = normalizePath(file.file);
    const kind = classifyEffortFile(norm);
    if (kind === 'generated') {
      generatedLines += fileChurn;
      continue;
    }

    const rawNoise = noiseLinesByFile?.get(norm) ?? noiseLinesByFile?.get(file.file) ?? 0;
    const clampedNoise = Math.max(0, Math.min(fileChurn, rawNoise));
    noiseLines += clampedNoise;
    const effective = fileChurn - clampedNoise;
    if (effective <= 0) continue;

    if (kind === 'test') {
      testLines += effective;
    } else if (kind === 'doc') {
      docLines += effective;
    } else {
      codeLines += effective;
      const area = areaOfPath(norm);
      areaMap.set(area, (areaMap.get(area) ?? 0) + effective);
    }
  }

  const areas: AreaEffort[] = [...areaMap.entries()]
    .map(([area, lines]) => ({ area, lines }))
    .sort((a, b) => b.lines - a.lines || a.area.localeCompare(b.area));

  const weighted = codeLines + Math.floor(testLines / 3) + Math.floor(docLines / 5);
  const readingMinutes = Math.ceil((weighted * 60) / 400);
  const contextSwitchMinutes = Math.max(0, areas.length - 1) * 3;
  const rawMinutes = readingMinutes + contextSwitchMinutes;
  const minutes = totalLines > 0 && (weighted > 0 || areas.length > 0) ? Math.max(1, rawMinutes) : 0;

  return {
    minutes,
    level: levelFromMinutes(minutes),
    codeLines,
    testLines,
    docLines,
    generatedLines,
    noiseLines,
    totalLines,
    areas,
  };
}
