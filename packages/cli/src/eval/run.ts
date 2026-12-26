#!/usr/bin/env bun
/**
 * Eval harness for Diff Dad's narrative generation and TUI review engine.
 *
 * Runs each fixture through generateNarrative (`--engine=cli`, default) or the
 * TUI review engine (`--engine=tui`), scores the output, and writes a baseline
 * JSON snapshot (CLI mode) or prints recall / false-positive metrics (TUI mode).
 *
 * Usage:
 *   bun packages/cli/src/eval/run.ts                   # run all CLI narrative fixtures, write baseline
 *   bun packages/cli/src/eval/run.ts --fixture=auth-token-validation
 *   bun packages/cli/src/eval/run.ts --output=path.json
 *   bun packages/cli/src/eval/run.ts --engine=tui      # run all 9 fixtures through TUI review engine
 *   bun packages/cli/src/eval/run.ts --engine=tui --dry-run
 *
 * Requires an AI provider configured on the settings page (or env vars consumed
 * by readConfig). The same provider is used for both the output under test and
 * the judge — for stronger isolation, set DIFFDAD_JUDGE_PROVIDER /
 * DIFFDAD_JUDGE_MODEL to use a different model for judging.
 */
import { mkdir, writeFile } from 'fs/promises';
import { dirname, resolve } from 'path';
import { parseDiff } from '../../../tui/src/review-engine/diff.ts';
import { review as runTuiReview } from '../../../tui/src/review-engine/review.ts';
import { loadRules } from '../../../tui/src/review-engine/rules.ts';
import type { Host as TuiHost, Result as TuiReviewResult } from '../../../tui/src/review-engine/types.ts';
import { readConfig } from '../config';
import type { DiffFile } from '../github/types';
import { callAi, generateNarrative } from '../narrative/engine';
import type { CollapseResult } from '../narrative/collapse';
import type { NarrativeResponse } from '../narrative/types';
import { ALL_FIXTURES, FIXTURES } from './fixtures';
import {
  chaptersOrderedByRisk,
  countProseWords,
  scoreDefectDetection,
  scoreHotspotPlacement,
  scoreNarrative,
} from './judge';
import type { Baseline, DefectDetectionResult, EvalFixture, EvalRun, HotspotPlacementResult } from './types';

/**
 * The collapse state every harness run is scored against: available, with nothing collapsed.
 *
 * The harness calls `generateNarrative` without `options.repoContext`, and it cannot do otherwise — a
 * fixture is a synthetic PR and `PRMetadata` carries no owner/repo for `resolveRepoContext` to fetch a
 * snapshot from. With no snapshot there are no collapse decisions, so `available: true` with an empty
 * decision list is the literal truth here, where `available: false` would claim a fetch that never
 * happened had failed.
 *
 * Consequence worth stating plainly: `expanded` equals `covered` for every run this harness produces,
 * so what the probe reports is hotspot *coverage*. The expanded-versus-collapsed distinction is
 * exercised by `__tests__/eval-judge.test.ts` and by the served path, not from here.
 */
const NO_COLLAPSE: CollapseResult = { available: true, decisions: [], dividerBefore: null };

/** No narrative means nothing is scorable — not a zero, which would average in as a real miss. */
const HOTSPOTS_UNSCORED: HotspotPlacementResult = {
  status: 'n/a',
  placements: [],
  expandedOf: { expanded: 0, total: 0 },
};

export type TuiReviewScore = {
  score: TuiReviewResult['score'];
  findingCount: number;
  blockingCount: number;
  falsePositiveRisk: boolean;
  matchedHotspots: string[];
};

function normalizePath(p: string): string {
  return p
    .trim()
    .replace(/^[ab]\//, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/**
 * Serialize structured `DiffFile[]` fixtures into a standard `git diff` unified diff string
 * compatible with `packages/tui/src/review-engine/diff.ts`'s `parseDiff`.
 */
export function diffFilesToUnifiedDiff(files: readonly DiffFile[]): string {
  const chunks: string[] = [];
  for (const file of files) {
    const path = normalizePath(file.file);
    const lines: string[] = [`diff --git a/${path} b/${path}`];
    if (file.isNewFile) {
      lines.push('new file mode 100644');
      lines.push('--- /dev/null');
      lines.push(`+++ b/${path}`);
    } else if (file.isDeleted) {
      lines.push('deleted file mode 100644');
      lines.push(`--- a/${path}`);
      lines.push('+++ /dev/null');
    } else {
      lines.push(`--- a/${path}`);
      lines.push(`+++ b/${path}`);
    }
    for (const hunk of file.hunks) {
      const header = /^@@ -\d+/.test(hunk.header)
        ? hunk.header
        : `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
      lines.push(header);
      for (const line of hunk.lines) {
        const prefix = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
        lines.push(`${prefix}${line.content}`);
      }
    }
    chunks.push(lines.join('\n'));
  }
  return chunks.length > 0 ? `${chunks.join('\n')}\n` : '';
}

/**
 * Deterministically score a TUI review-engine `Result` against an `EvalFixture`'s ground truth:
 * - `blockingCount` counts logic findings at P0 or P1 (the priorities that hold a merge).
 * - `falsePositiveRisk` is true when a fixture explicitly marked safe (`shouldNotBeSafe === false`)
 *   receives one or more blocking findings.
 * - `matchedHotspots` lists declared `expectedHotspots` referenced by at least one finding.
 */
export function scoreTuiReviewResult(result: TuiReviewResult, fixture: EvalFixture): TuiReviewScore {
  const findingCount = result.findings.length;
  const blockingCount = result.findings.filter(
    (f) => (f.type ?? 'logic') === 'logic' && (f.priority === 'P0' || f.priority === 'P1'),
  ).length;
  const falsePositiveRisk = fixture.groundTruth.shouldNotBeSafe === false && blockingCount > 0;
  const findingPaths = new Set(result.findings.map((f) => normalizePath(f.path)));
  const matchedHotspots = (fixture.groundTruth.expectedHotspots ?? []).filter((hotspot) =>
    findingPaths.has(normalizePath(hotspot)),
  );
  return {
    score: result.score,
    findingCount,
    blockingCount,
    falsePositiveRisk,
    matchedHotspots,
  };
}

function reviewResultToNarrative(result: TuiReviewResult, fixture: EvalFixture): NarrativeResponse {
  return {
    title: fixture.pr.title,
    tldr: `Review score ${result.score}/5 with ${result.findings.length} finding(s).`,
    verdict: result.score <= 2 ? 'risky' : result.score <= 4 ? 'caution' : 'safe',
    readingPlan: [],
    concerns: result.findings.map((f) => ({
      category: 'logic' as const,
      file: f.path,
      line: f.line,
      question: `[${f.priority}] ${f.title}`,
      why: f.fix ? `${f.why} Fix: ${f.fix}` : f.why,
    })),
    chapters: [],
  };
}

function describeProvider(config: Awaited<ReturnType<typeof readConfig>>): string {
  if (!config.aiProvider) return 'local-cli';
  return `${config.aiProvider} (${config.aiModel ?? 'default'})`;
}

async function buildJudgeConfig(
  base: Awaited<ReturnType<typeof readConfig>>,
): Promise<Awaited<ReturnType<typeof readConfig>>> {
  const judgeProvider = process.env.DIFFDAD_JUDGE_PROVIDER as
    | 'anthropic'
    | 'openai'
    | 'openai-compatible'
    | 'ollama'
    | undefined;
  const judgeModel = process.env.DIFFDAD_JUDGE_MODEL;
  const judgeApiKey = process.env.DIFFDAD_JUDGE_API_KEY;
  if (!judgeProvider) return base;
  return {
    ...base,
    aiProvider: judgeProvider,
    aiModel: judgeModel ?? base.aiModel,
    aiApiKey: judgeApiKey ?? base.aiApiKey,
  };
}

async function runOne(
  fixture: EvalFixture,
  narrativeConfig: Awaited<ReturnType<typeof readConfig>>,
  judgeConfig: Awaited<ReturnType<typeof readConfig>>,
): Promise<EvalRun> {
  const errors: string[] = [];
  let provider = describeProvider(narrativeConfig);

  try {
    const startedAt = Date.now();
    let timeToFirstPartialMs: number | undefined;
    const result = await generateNarrative(
      fixture.pr,
      fixture.files,
      fixture.fileTree ?? fixture.files.map((f) => f.file),
      narrativeConfig,
      undefined,
      {
        onPartial: () => {
          if (timeToFirstPartialMs === undefined) timeToFirstPartialMs = Date.now() - startedAt;
        },
      },
    );
    const totalMs = Date.now() - startedAt;
    provider = result.provider;
    const proseWordCount = countProseWords(result.narrative);
    let scores = { comprehensiveness: 0, rationality: 0, conciseness: 0, expressiveness: 0, omission: 0 };
    let scoreNotes = '';
    try {
      const judged = await scoreNarrative(result.narrative, fixture, judgeConfig);
      scores = judged.scores;
      scoreNotes = judged.notes;
    } catch (err) {
      errors.push(`judge.scoreNarrative failed: ${(err as Error).message}`);
    }

    let defectDetection = {
      surfaced: 0,
      expected: fixture.groundTruth.expectedConcerns.length,
      detail: [] as { expected: string; surfaced: boolean; evidence?: string }[],
    };
    try {
      defectDetection = await scoreDefectDetection(result.narrative, fixture, judgeConfig);
    } catch (err) {
      errors.push(`judge.scoreDefectDetection failed: ${(err as Error).message}`);
    }

    return {
      fixtureId: fixture.id,
      provider,
      timeToFirstPartialMs,
      totalMs,
      proseWordCount,
      scores,
      scoreNotes,
      defectDetection,
      hotspotPlacement: scoreHotspotPlacement(result.narrative, fixture, NO_COLLAPSE),
      hasConcerns: result.narrative.concerns.length > 0,
      chaptersOrderedByRisk: chaptersOrderedByRisk(result.narrative),
      verdict: result.narrative.verdict,
      errors: errors.length > 0 ? errors : undefined,
    };
  } catch (err) {
    return {
      fixtureId: fixture.id,
      provider,
      totalMs: 0,
      proseWordCount: 0,
      scores: { comprehensiveness: 0, rationality: 0, conciseness: 0, expressiveness: 0, omission: 0 },
      scoreNotes: '',
      defectDetection: { surfaced: 0, expected: fixture.groundTruth.expectedConcerns.length, detail: [] },
      hotspotPlacement: HOTSPOTS_UNSCORED,
      hasConcerns: false,
      chaptersOrderedByRisk: false,
      verdict: 'caution',
      errors: [(err as Error).message],
    };
  }
}

async function runTuiEngine(
  fixtures: readonly EvalFixture[],
  config: Awaited<ReturnType<typeof readConfig>>,
  judgeConfig: Awaited<ReturnType<typeof readConfig>>,
  dryRun: boolean,
): Promise<void> {
  let totalBlockingFp = 0;
  let totalSafeFixtures = 0;
  const recalls: number[] = [];

  for (const fixture of fixtures) {
    process.stdout.write(`\n[tui:${fixture.id}] running${dryRun ? ' (dry-run)' : ''}... `);
    const t0 = Date.now();
    const diff = diffFilesToUnifiedDiff(fixture.files);
    const readBase: TuiHost['readBase'] = async (filePath) => {
      const baseFiles = fixture.baseFiles;
      if (!baseFiles) return undefined;
      return baseFiles[filePath] ?? baseFiles[normalizePath(filePath)];
    };

    let result: TuiReviewResult;
    let defectDetection: DefectDetectionResult = {
      surfaced: 0,
      expected: fixture.groundTruth.expectedConcerns.length,
      detail: [],
    };

    if (dryRun) {
      const parsed = parseDiff(diff);
      const rules = await loadRules(
        parsed.map((f) => f.path),
        readBase,
      );
      const sources = [...new Set([...rules.values()].flatMap((r) => r.sources))];
      result = {
        version: 1,
        head: fixture.pr.headSha,
        score: 5,
        findings: [],
        dropped: [],
        coverage: { files: parsed.length, reviewed: parsed.length, cached: 0, failed: [] },
        files: parsed.map((f) => ({ path: f.path, lines: '' })),
        tools: [],
        sources,
        usage: { ms: Date.now() - t0, runs: 0, tokens: 0, usd: 0 },
      };
    } else {
      const host: TuiHost = {
        tools: [],
        readBase,
        async run(req) {
          const system = `You are a code reviewer. Reply ONLY with valid JSON conforming to this schema:\n${JSON.stringify(req.schema)}`;
          const res = await callAi(config, system, req.prompt, 4096);
          return { text: res.text, model: config.aiModel };
        },
      };
      result = await runTuiReview(
        {
          diff,
          head: fixture.pr.headSha,
          context: `${fixture.pr.title}\n\n${fixture.pr.body}`,
        },
        host,
      );
      if (fixture.groundTruth.expectedConcerns.length > 0) {
        try {
          defectDetection = await scoreDefectDetection(reviewResultToNarrative(result, fixture), fixture, judgeConfig);
        } catch (err) {
          console.log(`\n  ! judge.scoreDefectDetection failed: ${(err as Error).message}`);
        }
      }
    }

    const elapsed = Date.now() - t0;
    const scored = scoreTuiReviewResult(result, fixture);
    if (fixture.groundTruth.shouldNotBeSafe === false) {
      totalSafeFixtures++;
      if (scored.falsePositiveRisk) totalBlockingFp++;
    }
    if (defectDetection.expected > 0) {
      recalls.push(defectDetection.surfaced / defectDetection.expected);
    }

    const expectedHotspots = fixture.groundTruth.expectedHotspots ?? [];
    const hotspotSummary =
      expectedHotspots.length > 0 ? `${scored.matchedHotspots.length}/${expectedHotspots.length}` : 'n/a';
    const recallSummary =
      defectDetection.expected > 0 ? `${defectDetection.surfaced}/${defectDetection.expected}` : 'n/a';
    const fpTag = scored.falsePositiveRisk ? ' FP!' : '';
    process.stdout.write(
      `done in ${(elapsed / 1000).toFixed(1)}s — score=${scored.score}/5 findings=${scored.findingCount} blocking=${scored.blockingCount}${fpTag} hotspots=${hotspotSummary} recall=${recallSummary}\n`,
    );
  }

  const avgRecall = recalls.length > 0 ? avg(recalls).toFixed(2) : 'n/a';
  console.log(
    `\nTUI Aggregate: fixtures=${fixtures.length} avgRecall=${avgRecall} falsePositiveBlocking=${totalBlockingFp}/${totalSafeFixtures}`,
  );
}

/** Exported so a unit test can assert the per-run numbers actually reach the baseline. */
export function aggregate(runs: EvalRun[]): Baseline['aggregate'] {
  if (runs.length === 0) {
    return {
      avgComprehensiveness: 0,
      avgRationality: 0,
      avgConciseness: 0,
      avgExpressiveness: 0,
      avgOmission: 0,
      avgTimeToFirstPartialMs: null,
      avgTotalMs: 0,
      avgProseWordCount: 0,
      avgDefectRecall: 0,
      avgHotspotPlacement: 0,
    };
  }
  const ttfp = runs.filter((r) => typeof r.timeToFirstPartialMs === 'number').map((r) => r.timeToFirstPartialMs!);
  const recall = runs
    .filter((r) => r.defectDetection.expected > 0)
    .map((r) => r.defectDetection.surfaced / r.defectDetection.expected);
  // Macro, like `recall` above: filter the not-applicable runs out, then average the per-run ratios.
  // A pooled `Σexpanded / Σtotal` would let the one fixture declaring three hotspots outweigh the three
  // declaring one, and the raw counts stay on each run either way, so nothing is lost by matching the
  // field this sits beside. `status: 'scored'` guarantees `total >= 1`, so there is no zero divisor.
  const hotspots = runs
    .filter((r) => r.hotspotPlacement.status === 'scored')
    .map((r) => r.hotspotPlacement.expandedOf.expanded / r.hotspotPlacement.expandedOf.total);
  return {
    avgComprehensiveness: avg(runs.map((r) => r.scores.comprehensiveness)),
    avgRationality: avg(runs.map((r) => r.scores.rationality)),
    avgConciseness: avg(runs.map((r) => r.scores.conciseness)),
    avgExpressiveness: avg(runs.map((r) => r.scores.expressiveness)),
    avgOmission: avg(runs.map((r) => r.scores.omission)),
    avgTimeToFirstPartialMs: ttfp.length > 0 ? Math.round(avg(ttfp)) : null,
    avgTotalMs: Math.round(avg(runs.map((r) => r.totalMs))),
    avgProseWordCount: Math.round(avg(runs.map((r) => r.proseWordCount))),
    avgDefectRecall: recall.length > 0 ? Number(avg(recall).toFixed(2)) : 0,
    avgHotspotPlacement: hotspots.length > 0 ? Number(avg(hotspots).toFixed(2)) : 0,
  };
}

function avg(xs: number[]): number {
  if (xs.length === 0) return 0;
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

async function main() {
  const args = Bun.argv.slice(2);
  const engineFlag = args.find((a) => a.startsWith('--engine='))?.split('=')[1] ?? 'cli';
  const dryRun = args.includes('--dry-run');
  const fixtureFlag = args.find((a) => a.startsWith('--fixture='))?.split('=')[1];
  const outputFlag = args.find((a) => a.startsWith('--output='))?.split('=')[1];
  const outputPath = resolve(outputFlag ?? 'packages/cli/eval-baseline/baseline.json');

  if (engineFlag !== 'cli' && engineFlag !== 'tui') {
    console.error(`Unknown --engine value: ${engineFlag} (expected "cli" or "tui")`);
    process.exit(1);
  }

  const config = await readConfig();
  const judgeConfig = await buildJudgeConfig(config);

  if (engineFlag === 'tui') {
    const fixtures = fixtureFlag ? ALL_FIXTURES.filter((f) => f.id === fixtureFlag) : ALL_FIXTURES;
    if (fixtures.length === 0) {
      console.error(`No fixture matched: ${fixtureFlag}`);
      process.exit(1);
    }
    await runTuiEngine(fixtures, config, judgeConfig, dryRun);
    return;
  }

  if (!config.aiProvider) {
    console.warn(
      'warning: no API provider configured. Eval will use the local CLI fallback (no streaming, no latency telemetry).',
    );
  }

  const fixtures = fixtureFlag ? FIXTURES.filter((f) => f.id === fixtureFlag) : FIXTURES;
  if (fixtures.length === 0) {
    console.error(`No fixture matched: ${fixtureFlag}`);
    process.exit(1);
  }

  const runs: EvalRun[] = [];
  for (const fixture of fixtures) {
    process.stdout.write(`\n[${fixture.id}] running... `);
    const t0 = Date.now();
    const run = await runOne(fixture, config, judgeConfig);
    const elapsed = Date.now() - t0;
    runs.push(run);
    const verdictTag = run.verdict;
    const recall =
      run.defectDetection.expected > 0 ? `${run.defectDetection.surfaced}/${run.defectDetection.expected}` : 'n/a';
    // Printed, not only written to the baseline: the probe is run by hand after a prompt change and the
    // answer should be readable without opening a file.
    const hp = run.hotspotPlacement;
    const hotspots = hp.status === 'scored' ? `${hp.expandedOf.expanded}/${hp.expandedOf.total}` : 'n/a';
    process.stdout.write(
      `done in ${(elapsed / 1000).toFixed(1)}s — verdict=${verdictTag} concerns=${run.hasConcerns ? 'y' : 'n'} recall=${recall} hotspots=${hotspots}\n`,
    );
    for (const p of hp.placements) {
      if (p.covered && p.expanded) continue;
      const where = p.covered ? `covered by ch${p.chapterIndex} but collapsed` : 'in no chapter';
      console.log(`  ! hotspot ${p.file} ${where}`);
    }
    const s = run.scores;
    console.log(
      `  scores: comp=${s.comprehensiveness} rat=${s.rationality} con=${s.conciseness} exp=${s.expressiveness} omit=${s.omission}${run.scoreNotes ? `\n  notes: ${run.scoreNotes}` : ''}`,
    );
    if (run.errors?.length) {
      for (const e of run.errors) console.log(`  ! ${e}`);
    }
  }

  const baseline: Baseline = {
    generatedAt: new Date().toISOString(),
    provider: describeProvider(config),
    judgeProvider: describeProvider(judgeConfig),
    runs,
    aggregate: aggregate(runs),
  };

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(baseline, null, 2) + '\n');
  console.log(`\nBaseline written: ${outputPath}`);
  console.log(
    `Aggregate: comp=${baseline.aggregate.avgComprehensiveness.toFixed(2)} rat=${baseline.aggregate.avgRationality.toFixed(2)} con=${baseline.aggregate.avgConciseness.toFixed(2)} exp=${baseline.aggregate.avgExpressiveness.toFixed(2)} omit=${baseline.aggregate.avgOmission.toFixed(2)} recall=${baseline.aggregate.avgDefectRecall} hotspots=${baseline.aggregate.avgHotspotPlacement} ttfp=${baseline.aggregate.avgTimeToFirstPartialMs ?? 'n/a'}ms total=${baseline.aggregate.avgTotalMs}ms`,
  );
}

// Guarded because `aggregate` is now imported by a unit test, following `cli.ts`. Unguarded, importing
// this module would run every fixture through a real provider, spend tokens and write a baseline file
// from inside `bun test`.
if (import.meta.main) void main();
