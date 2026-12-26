/**
 * The review engine, free of pi and of any other host: it imports nothing outside this package and node itself.
 * A caller passes in a Host (how to run a model session, how to read a file at the base commit) and gets a Result back.
 */
export { review } from './review.ts';
export { score } from './score.ts';
export { impactOf } from './impact.ts';
export { fromThreads, THREADS_QUERY } from './threads.ts';
export {
  findingFingerprint,
  inlineMarker,
  toComment,
  toInlineBody,
  toReviewSummary,
  toText,
  type CommentOptions,
  type TextOptions,
} from './format.ts';
export {
  CLAUDE_DISALLOWED_GUIDELINE_PATTERNS,
  findForbiddenRuleHits,
  ignores,
  inScope,
  isGuidelineFile,
  loadRules,
  type DocRef,
  type FileRules,
  type GuidelineBlock,
  type ProseEntry,
  type Rule,
  type RulePreHint,
} from './rules.ts';
export {
  createDismissalRecord,
  escapeXmlText,
  formatDismissedBeforeBlock,
  summarizeDismissals,
  type CreateDismissalInput,
  type DismissalRecord,
} from './learned.ts';
export {
  parseDiff,
  annotateDiff,
  anchored,
  inDiffHunk,
  diffSnippet,
  type ChangedFile,
  type DiffSnippetLine,
  type Hunk,
} from './diff.ts';
export type {
  Coverage,
  Finding,
  FindingType,
  Host,
  Impact,
  Input,
  Lens,
  Priority,
  ProgressEvent,
  Result,
  ReviewSession,
  RubricCategory,
  RubricVerdict,
  RunRequest,
  Score,
  Tool,
  Usage,
} from './types.ts';
