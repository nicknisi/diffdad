import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { TracePrompt, TraceSessionSummary } from './types.ts';

const MAX_PROMPTS_PER_SESSION = 6;
const MAX_PROMPT_CHARS = 280;
const TOP_SESSIONS = 3;

export interface LocalTraceRoot {
  readonly agent: TraceSessionSummary['agent'];
  readonly dir: string;
}

export interface FindLocalTracesOptions {
  readonly branch?: string;
  readonly repoDirHints: readonly string[];
  readonly changedFiles: readonly string[];
  readonly roots?: readonly LocalTraceRoot[];
}

function collapseWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Verifies that `promptText` is a verbatim (whitespace-collapsed) substring of the raw transcript
 * contents. Unverified prompts are never displayed in the TUI.
 */
export function verifyPromptInTranscript(promptText: string, transcriptContents: string): boolean {
  const needle = collapseWs(promptText);
  if (!needle) return false;
  return collapseWs(transcriptContents).includes(needle);
}

async function listJsonlFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 3) return [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsonlFiles(full, depth + 1)));
    } else if (entry.name.endsWith('.jsonl')) {
      files.push(full);
    }
  }
  return files;
}

function extractUserTextFromEntry(entry: Record<string, unknown>): string | null {
  // Claude Code / Pi / Codex JSONL user message shapes.
  const role =
    entry['role'] ??
    (typeof entry['message'] === 'object' && entry['message'] !== null
      ? (entry['message'] as Record<string, unknown>)['role']
      : undefined) ??
    entry['type'];
  if (role !== 'user') return null;

  const content =
    entry['content'] ??
    (typeof entry['message'] === 'object' && entry['message'] !== null
      ? (entry['message'] as Record<string, unknown>)['content']
      : undefined);

  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
      } else if (typeof part === 'object' && part !== null) {
        const rec = part as Record<string, unknown>;
        if (rec['type'] === 'text' && typeof rec['text'] === 'string') {
          parts.push(rec['text']);
        }
      }
    }
    return parts.join('\n').trim() || null;
  }
  return null;
}

function parseSessionTranscript(raw: string): {
  readonly sessionId?: string;
  readonly branch?: string;
  readonly cwd?: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly prompts: readonly TracePrompt[];
} {
  let sessionId: string | undefined;
  let branch: string | undefined;
  let cwd: string | undefined;
  let startedAt = '';
  let endedAt = '';
  const prompts: TracePrompt[] = [];
  const seen = new Set<string>();

  for (const line of raw.split('\n')) {
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!sessionId && typeof obj['sessionId'] === 'string') sessionId = obj['sessionId'];
    if (!sessionId && typeof obj['id'] === 'string' && obj['type'] === 'session') sessionId = obj['id'];
    if (!branch && typeof obj['gitBranch'] === 'string') branch = obj['gitBranch'];
    if (!branch && typeof obj['branch'] === 'string') branch = obj['branch'];
    if (!cwd && typeof obj['cwd'] === 'string') cwd = obj['cwd'];
    const ts = typeof obj['timestamp'] === 'string' ? obj['timestamp'] : '';
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    if (prompts.length >= MAX_PROMPTS_PER_SESSION) continue;
    const text = extractUserTextFromEntry(obj);
    if (!text) continue;
    const cleaned = collapseWs(text);
    if (!cleaned || cleaned.startsWith('/')) continue;
    const truncated = cleaned.length > MAX_PROMPT_CHARS;
    const slice = truncated ? cleaned.slice(0, MAX_PROMPT_CHARS).trimEnd() : cleaned;
    if (seen.has(slice)) continue;
    seen.add(slice);
    prompts.push({
      text: slice,
      verified: verifyPromptInTranscript(slice, raw),
      ...(truncated ? { truncated: true } : {}),
    });
  }

  return {
    ...(sessionId ? { sessionId } : {}),
    ...(branch ? { branch } : {}),
    ...(cwd ? { cwd } : {}),
    startedAt,
    endedAt,
    prompts,
  };
}

export function defaultLocalTraceRoots(home: string = homedir()): readonly LocalTraceRoot[] {
  return [
    { agent: 'claude', dir: join(home, '.claude', 'projects') },
    { agent: 'pi', dir: join(home, '.pi', 'agent', 'sessions') },
    { agent: 'codex', dir: join(home, '.codex', 'sessions') },
  ];
}

/**
 * Find matching local agent sessions (Claude Code, Pi, Codex) with strict identity rungs:
 * a session MUST match the branch, repo directory hint, or >= 2 changed files (never recency alone).
 */
export async function findLocalTraces(opts: FindLocalTracesOptions): Promise<TraceSessionSummary[]> {
  const roots = opts.roots ?? defaultLocalTraceRoots();
  const hints = opts.repoDirHints.map((h) => h.toLowerCase()).filter(Boolean);
  const scored: Array<{ readonly score: number; readonly summary: TraceSessionSummary }> = [];

  for (const root of roots) {
    const files = await listJsonlFiles(root.dir);
    for (const file of files) {
      let raw: string;
      try {
        raw = await readFile(file, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseSessionTranscript(raw);
      if (parsed.prompts.length === 0) continue;

      let score = 0;
      if (opts.branch && parsed.branch && parsed.branch === opts.branch) score += 100;
      if (parsed.cwd && hints.includes(basename(parsed.cwd).toLowerCase())) score += 40;
      let fileMatches = 0;
      for (const cf of opts.changedFiles) {
        if (cf && raw.includes(cf)) fileMatches++;
      }
      if (fileMatches >= 2) score += 60;
      if (score === 0) continue; // Identity rung required.

      scored.push({
        score,
        summary: {
          sessionId: parsed.sessionId ?? basename(file, '.jsonl'),
          agent: root.agent,
          startedAt: parsed.startedAt,
          endedAt: parsed.endedAt,
          ...(parsed.branch ? { branch: parsed.branch } : {}),
          userPrompts: parsed.prompts,
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.summary.endedAt.localeCompare(a.summary.endedAt));
  return scored.slice(0, TOP_SESSIONS).map((s) => s.summary);
}
