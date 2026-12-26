import type { DismissalRecord } from './learned.ts';

/** Read-only tools a host may grant a review session. */
export type Tool = 'read' | 'grep' | 'find' | 'ast_search';

export type Priority = 'P0' | 'P1' | 'P2';

export type Score = 1 | 2 | 3 | 4 | 5;

/** What a finding is about: a bug, a misuse of the language or one of its libraries, or a matter of form. */
export type FindingType = 'logic' | 'syntax' | 'style';

export interface Usage {
  tokens?: number;
  usd?: number;
  /** Complete session counts. Tool calls are assistant requests, not confirmed executions. */
  breakdown?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    turns: number;
    toolCalls: number;
  };
}

export interface RunRequest {
  /** The lens asking, or `verify`, so a host can pick a model for each. */
  lens: string;
  prompt: string;
  /** The host's own `tools`, passed back so one function can serve every session. */
  tools: readonly Tool[];
  /** JSON Schema of the reply, for hosts that can enforce one. The core checks the reply either way. */
  schema: object;
}

export interface ProgressEvent {
  /** Stage key, e.g. `pr`, `review`, `verify`, `impact`. */
  stage: string;
  /** Short human label while running, or summary when done/failed. */
  label: string;
  /** `start` begins or updates a stage; `done` finishes it; `fail` marks it failed. */
  state: 'start' | 'done' | 'fail';
}

/** Everything the core needs from its caller. The core does no I/O of its own. */
export interface Host {
  /** Run one read-only model session and return its final text. The core runs each stage concurrently; hosts that need a limit queue here. */
  run(request: RunRequest): Promise<{
    text: string;
    usage?: Usage;
    /** Which model answered. The second look reads its ratings on that model's scale, so pass it when you know it. */
    model?: string;
    onInvalid?: () => void;
  }>;
  /** A file as it was at the base commit, so a change can't edit the rules it is reviewed against. */
  readBase(path: string): Promise<string | undefined>;
  /** Optional base-commit tree listing (for discovering scoped .claude/rules and .github/instructions files). */
  listBase?(): Promise<readonly string[]>;
  /** Read-only tools this host grants its review sessions. May be empty. */
  tools: readonly Tool[];
  /** Optional status updates as stages start and finish (for example to drive a terminal spinner). */
  progress?(event: ProgressEvent): void;
}

/** One angle of review: its own instructions, run over every unit of the diff. */
export interface Lens {
  name: string;
  instructions: string;
  /** The types this lens may report. A finding that names none of them gets the first. Defaults to `logic`. */
  types?: readonly FindingType[];
}

export interface Finding {
  /** Non-scoring personal feedback, excluded from the ordinary review cache. */
  preference?: string;
  /** Stable 12-char code identity. Distinct findings sharing an anchor also use their normalized titles. */
  id?: string;
  priority: Priority;
  /** Only `logic` findings count toward the score. Absent means `logic`, as in results written before findings had a type. */
  type?: FindingType;
  path: string;
  /** A line on the new side of the diff. */
  line: number;
  title: string;
  why: string;
  /** Suggested repair, not evidence for verification. Older results may not include one. */
  fix?: string;
  lens: string;
  /** What the second look said about it, whether it kept or downgraded it. */
  check?: string;
  /** The priority before the second look downgraded it to P2. */
  was?: Priority;
}

export type RubricCategory = 'alignment' | 'impact' | 'verification' | 'rollback' | 'detection';

export interface RubricVerdict {
  category: RubricCategory;
  verdict: 1 | 2 | 3;
  label: string;
  why: string;
}

/** How much is at stake if the change is wrong, whatever the review found. For deciding whether a person should look, not whether the code is right. */
export interface Impact {
  /** 1 to 5. */
  level: Score;
  /** Levels 1 and 2 are low, 3 is medium, 4 and 5 are high. */
  band: 'low' | 'medium' | 'high';
  /** `signals` when only code looked at the diff. `model` when a session also filled in the rubric. */
  by: 'signals' | 'model';
  /** What raised the level. Those from `signals` set the floor, and those from `model` can only add to it. */
  reasons: { signal: string; detail: string; from: 'signals' | 'model' }[];
  /** Every category the model pass rated, including the ones that passed. Present when `by` is `model`. */
  rubric?: RubricVerdict[];
  /** Named SHA-256 input hashes the model rubric judged, so re-runs reuse verdicts when none of them moved. */
  basis?: Record<string, string>;
  /** Why the model pass gave nothing, when it was asked for. The level is then the floor alone. */
  error?: string;
}

export interface Coverage {
  /** Changed files that are not ignored. */
  files: number;
  /** Files every lens and the second look finished on in this run. */
  reviewed: number;
  /** Files unchanged since `prior`, whose findings were carried over. */
  cached: number;
  /** Model sessions that threw or answered with something other than the JSON asked for. */
  failed: { lens: string; error: string }[];
}

/** One CLI reviewer invocation. Backend-reported values are distinct from requested settings. */
export interface ReviewSession extends Usage {
  lens: string;
  backend: string;
  model?: string;
  thinking: string;
  reportedModel?: string;
  reportedThinking?: string;
  failed?: boolean;
}

export interface Result {
  version: 1;
  /** The exact comparison used by the CLI. Older saved results have no scope. */
  scope?: {
    kind: 'local' | 'pr';
    label: string;
    base: string;
    baseRef: string;
    baseTip?: string;
    pr?: string;
    untracked: number;
    automatic?: boolean;
    fallback?: string;
  };
  ignored?: string[];
  appliedRules?: { path: string; ids: string[] }[];
  preferences?: { id: string; paths: string[]; hash: string; error?: string }[];
  preferencesDisabled?: boolean;
  /** Absent on legacy results and hosts that don't record session metadata. */
  sessions?: ReviewSession[];
  /** Fresh sweep results must not seed incremental reviews. */
  sweep?: true;
  /** Local comparison with the last complete review of the same target and scope. */
  delta?: {
    previousScore: Score;
    previousCounts?: Record<Priority, number>;
    added: string[];
    remaining: number;
    /** Findings of the last review that this one checked and found fixed. */
    fixed?: number;
    /** The ones that are gone without anybody checking. */
    notReported: string[];
  };
  head: string;
  score: Score;
  findings: Finding[];
  /** Findings left out of the score, and why. Kept so nothing a lens said is lost silently. */
  dropped: {
    finding: Finding;
    reason: string;
    /** ID of the finding this one repeats, when it was reported in more than one place. */
    sameAs?: string;
  }[];
  coverage: Coverage;
  /** Files fully reviewed, and what was read in each: a hash for every added or removed line. Pass the Result back as `prior` to review only what was edited since. */
  files: {
    path: string;
    lines: string;
    guidanceTruncated?: true;
    /** The review of later edits did not finish, so `lines` is from the one before. */
    pending?: true;
  }[];
  /** How the review was set up. A `prior` made another way is not reused. Absent on results from older versions. */
  setup?: { key: string; types: FindingType[] };
  /** The tools the reviewers had. */
  tools: Tool[];
  /** Present only when the host asked for it. It does not change the score. */
  impact?: Impact;
  /** Where the findings came from, when that is not a review by this engine: for example another bot's open review threads. */
  origin?: string;
  /** The repository's own rule and guidance files the review used, as they were at the base commit. Empty when it has none. */
  sources: string[];
  usage: { ms: number; runs: number; tokens: number; usd: number };
}

export interface Input {
  /** `git -c core.quotePath=false diff <base>..<head>`, with the default a/ and b/ prefixes. */
  diff: string;
  head: string;
  /** Non-empty custom lenses replace the built-in reviewers. */
  lenses?: readonly Lens[];
  /** Use one general logic reviewer instead of three. Does not affect custom lenses or notes. */
  quick?: boolean;
  /** Thorough single pass with all built-in logic reviewers. Ignores prior; incompatible with quick or custom lenses. */
  sweep?: boolean;
  /** What the built-in review looks for. Defaults to `['logic']`. Not used when `lenses` is given. */
  types?: readonly FindingType[];
  /** The last Result for this change. Its findings are checked by name, and only lines edited since can add new ones. */
  prior?: Result;
  /** Also say how much is at stake: `signals` is plain code and costs nothing, `model` adds one session that can only raise it. Off by default. */
  impact?: 'signals' | 'model';
  /** What this change is meant to do, such as a pull request title and description. Gives reviewers the stated scope, and adds Alignment to the impact rubric when `impact` is `model`. */
  context?: string;
  /** Rule ids to leave out of prompts, for rules a CI lint check already enforces. */
  skipRules?: readonly string[];
  /** Largest diff, in characters, sent to one session. Files are never split. */
  unitChars?: number;
  /** Optional annotation attached to the `<diff>` wrapper (e.g. omitted noise hunks). */
  diffNote?: string;
  /** Optional repo-wide caller / observable-reader / SQL-migration context block. */
  repoContext?: string;
  /** Prior locally dismissed proposals in this repository, used as a soft noise-reduction prior. */
  dismissals?: readonly DismissalRecord[];
}
