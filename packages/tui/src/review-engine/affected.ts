import { posix } from 'node:path';
import type { ChangedFile } from './diff.ts';
import type { Host } from './types.ts';

// Match TypeScript sources to their emitted JS names.
const moduleName = (path: string) => path.replace(/\/$/, '').replace(/\.[cm]?[jt]sx?$/, '');

/** Walk static relative imports backwards, only within the files eligible for this review. */
export async function affectedCallers(files: readonly ChangedFile[], changed: Set<string>, host: Host) {
  const affected = new Set(changed);
  if (!changed.size) return affected;
  const callers = new Map<string, Set<string>>();
  for (const file of files) {
    if (changed.has(file.path) || !/\.[cm]?[jt]sx?$/.test(file.path)) continue;
    // Read unchanged imports at the original path, but resolve them from the destination.
    const base = (await host.readBase(file.oldPath ?? file.path)) ?? '';
    // Deletions and no-newline markers can interrupt a multiline import on the new side.
    const source = base + '\n' + file.text.replace(/^[-\\].*|^[ +]/gm, '');
    for (const match of source.matchAll(
      /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"](\.\.?(?:\/[^'"\r\n]*)?)['"]/g,
    )) {
      const dependency = moduleName(posix.join(posix.dirname(file.path), match[1]!));
      const paths = callers.get(dependency) ?? new Set<string>();
      paths.add(file.path);
      callers.set(dependency, paths);
    }
  }
  // Set iteration visits newly added callers, and stops at cycles.
  for (const path of affected) {
    const name = moduleName(path);
    const names = posix.basename(name) === 'index' ? [name, posix.dirname(name)] : [name];
    for (const key of names) for (const caller of callers.get(key) ?? []) affected.add(caller);
  }
  return affected;
}
