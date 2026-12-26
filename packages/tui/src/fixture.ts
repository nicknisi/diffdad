import type { RecapEngineAdapter, ReviewEngineAdapter, StoryEngineAdapter } from './adapters.ts';
import { computeEffort } from './effort.ts';
import { computeChapterKey, computeHunkAnchor, findingFingerprint, hashHunkLines } from './hash.ts';
import type {
  CheckRun,
  DiffFile,
  DiffHunk,
  DiffLine,
  PrSnapshot,
  RecapDocument,
  ReviewResult,
  StoryChapter,
  StoryDocument,
  TraceSessionSummary,
  VerifiedFinding,
} from './types.ts';

function makeHunk(oldStart: number, newStart: number, spec: readonly string[]): DiffHunk {
  let oldLine = oldStart;
  let newLine = newStart;
  let oldCount = 0;
  let newCount = 0;
  const lines: DiffLine[] = [];

  for (const raw of spec) {
    const prefix = raw[0];
    const content = raw.slice(1);
    if (prefix === '+') {
      lines.push({ type: 'add', content, lineNumber: { new: newLine } });
      newLine += 1;
      newCount += 1;
    } else if (prefix === '-') {
      lines.push({ type: 'remove', content, lineNumber: { old: oldLine } });
      oldLine += 1;
      oldCount += 1;
    } else {
      lines.push({ type: 'context', content, lineNumber: { old: oldLine, new: newLine } });
      oldLine += 1;
      newLine += 1;
      oldCount += 1;
      newCount += 1;
    }
  }

  return {
    header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    oldStart,
    oldCount,
    newStart,
    newCount,
    lines,
    contentHash: hashHunkLines(lines),
  };
}

export const DEMO_HEAD_SHA_V1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
export const DEMO_HEAD_SHA_V2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0f98765432';

export const DEMO_THREAD_REFRESH_ID = 101;
export const DEMO_THREAD_PKCE_ID = 102;

const REFRESH_HUNK_SPEC = [
  ' export async function rotateRefreshToken(store: SessionStore, token: string) {',
  '-  const session = await store.findByToken(token);',
  '+  const session = await store.findByTokenHash(sha256(token));',
  '   if (!session) throw new AuthError("invalid_grant");',
  '+  if (session.usedAt !== null) {',
  '+    await store.revokeFamily(session.familyId);',
  '+    throw new AuthError("refresh_token_reused");',
  '+  }',
  '+  const nextToken = generateOpaqueToken(32);',
  '+  await store.markUsed(session.id, Date.now());',
  '+  await store.insertToken({ familyId: session.familyId, hash: sha256(nextToken) });',
  '+  return { accessToken: signAccessToken(session), refreshToken: nextToken };',
  ' }',
] as const;

const STORE_HUNK_SPEC = [
  ' export interface SessionStore {',
  '-  findByToken(token: string): Promise<SessionRecord | null>;',
  '+  findByTokenHash(hash: string): Promise<SessionRecord | null>;',
  '+  markUsed(id: string, usedAt: number): Promise<void>;',
  '+  revokeFamily(familyId: string): Promise<void>;',
  '+  insertToken(input: { familyId: string; hash: string }): Promise<void>;',
  ' }',
] as const;

const PKCE_HUNK_SPEC_V1 = [
  ' export function verifyPkceChallenge(verifier: string, challenge: string): boolean {',
  '+  if (verifier.length < 43 || verifier.length > 128) return false;',
  '+  const computed = base64UrlSha256(verifier);',
  '+  return computed === challenge;',
  ' }',
] as const;

const PKCE_HUNK_SPEC_V2 = [
  ' export function verifyPkceChallenge(verifier: string, challenge: string): boolean {',
  '+  if (verifier.length < 43 || verifier.length > 128) return false;',
  '+  const computed = Buffer.from(base64UrlSha256(verifier), "utf8");',
  '+  const expected = Buffer.from(challenge, "utf8");',
  '+  if (computed.length !== expected.length) return false;',
  '+  return timingSafeEqual(computed, expected);',
  ' }',
] as const;

const LOCKFILE_HUNK_SPEC = [
  ' packages:',
  '-  jose@5.9.2:',
  '+  jose@5.9.6:',
  '     resolution: { integrity: sha512-demo-fixture-hash }',
] as const;

const PRUNE_HUNK_SPEC_V1 = [
  ' export function buildPruneCutoff(nowMs: number, retentionDays: number): number {',
  '+  const clamped = Math.max(1, Math.min(365, retentionDays));',
  '+  return nowMs - clamped * 86_400_000;',
  ' }',
] as const;

const UNCOVERED_CONFIG_HUNK_SPEC = [
  ' export const DEFAULT_AUTH_CONFIG = {',
  '   issuer: "https://api.workos.com",',
  '+  refreshTokenTtlSeconds: 60 * 60 * 24 * 30,',
  '+  reuseGraceWindowMs: 0,',
  ' };',
] as const;

export function buildDemoFilesV1(): DiffFile[] {
  return [
    {
      file: 'src/sessions/refresh.ts',
      hunks: [makeHunk(18, 18, REFRESH_HUNK_SPEC)],
    },
    {
      file: 'src/sessions/store.ts',
      hunks: [makeHunk(4, 4, STORE_HUNK_SPEC)],
    },
    {
      file: 'src/oauth/pkce.ts',
      hunks: [makeHunk(10, 10, PKCE_HUNK_SPEC_V1)],
    },
    {
      file: 'pnpm-lock.yaml',
      hunks: [makeHunk(410, 410, LOCKFILE_HUNK_SPEC)],
    },
    {
      file: 'src/audit/prune.ts',
      isNewFile: true,
      hunks: [makeHunk(1, 1, PRUNE_HUNK_SPEC_V1)],
    },
    {
      file: 'src/config/defaults.ts',
      hunks: [makeHunk(1, 1, UNCOVERED_CONFIG_HUNK_SPEC)],
    },
  ];
}

/**
 * Push V2 diff fixture used by both demo simulator and deterministic tests:
 * - `src/sessions/refresh.ts` + `src/sessions/store.ts`: lines shift (+12) WITHOUT changing hunk content -> re-anchors via contentHash and preserves chapter reviewed mark.
 * - `src/oauth/pkce.ts`: hunk lines modified (timingSafeEqual fix) -> contentHash changes, chapter reviewed mark resets.
 * - `src/audit/prune.ts`: file removed from PR -> chapter 4 reference cannot re-anchor and is flagged in `droppedRefs`.
 * - `pnpm-lock.yaml` & `src/config/defaults.ts`: unchanged.
 */
export function buildDemoFilesV2(): DiffFile[] {
  return [
    {
      file: 'src/sessions/refresh.ts',
      hunks: [makeHunk(30, 30, REFRESH_HUNK_SPEC)],
    },
    {
      file: 'src/sessions/store.ts',
      hunks: [makeHunk(16, 16, STORE_HUNK_SPEC)],
    },
    {
      file: 'src/oauth/pkce.ts',
      hunks: [makeHunk(10, 10, PKCE_HUNK_SPEC_V2)],
    },
    {
      file: 'pnpm-lock.yaml',
      hunks: [makeHunk(410, 410, LOCKFILE_HUNK_SPEC)],
    },
    {
      file: 'src/config/defaults.ts',
      hunks: [makeHunk(1, 1, UNCOVERED_CONFIG_HUNK_SPEC)],
    },
  ];
}

export function buildDemoChecksPassing(): CheckRun[] {
  return [
    { id: 1, name: 'typecheck', status: 'completed', conclusion: 'success', summary: '0 errors' },
    { id: 2, name: 'unit-tests', status: 'completed', conclusion: 'success', summary: '148 passed' },
    { id: 3, name: 'security-audit', status: 'completed', conclusion: 'success', summary: 'no high advisories' },
  ];
}

export function buildDemoChecksWithFailure(): CheckRun[] {
  return [
    { id: 1, name: 'typecheck', status: 'completed', conclusion: 'success', summary: '0 errors' },
    {
      id: 2,
      name: 'unit-tests',
      status: 'completed',
      conclusion: 'failure',
      summary: 'FAIL src/sessions/refresh.test.ts: concurrent refresh race returned 2 tokens',
    },
    { id: 3, name: 'security-audit', status: 'completed', conclusion: 'success', summary: 'no high advisories' },
  ];
}

export interface DemoFixtureBundle {
  readonly snapshot: PrSnapshot;
  readonly review: ReviewResult;
  readonly story: StoryDocument;
  readonly recap: RecapDocument;
  readonly traces: readonly TraceSessionSummary[];
}

export interface DemoFixtureOptions {
  /** Optionally attach an open P1 blocker inside the suppressed mechanical chapter to exercise escalation. */
  readonly escalateSuppressedChapter?: boolean;
  /** Override PR title (e.g. for ANSI escape injection testing). */
  readonly prTitleOverride?: string;
  /** Override first comment body (e.g. for ANSI escape injection testing). */
  readonly firstCommentOverride?: string;
}

export function buildDemoFixture(options: DemoFixtureOptions = {}): DemoFixtureBundle {
  const files = buildDemoFilesV1();
  const refreshFile = files[0]!;
  const storeFile = files[1]!;
  const pkceFile = files[2]!;
  const lockFile = files[3]!;
  const pruneFile = files[4]!;

  const ch1Hunks = [
    {
      file: refreshFile.file,
      hunkIndex: 0,
      note: 'Hashes incoming token, revokes whole family on reuse, and issues replacement.',
      anchor: computeHunkAnchor(refreshFile, 0),
    },
    {
      file: storeFile.file,
      hunkIndex: 0,
      note: 'Replaces plaintext lookup with hash lookup plus family revocation methods.',
      anchor: computeHunkAnchor(storeFile, 0),
    },
  ];
  const ch2Hunks = [
    {
      file: pkceFile.file,
      hunkIndex: 0,
      note: 'Enforces RFC 7636 verifier length bounds before S256 challenge comparison.',
      anchor: computeHunkAnchor(pkceFile, 0),
    },
  ];
  const ch3Hunks = [
    {
      file: lockFile.file,
      hunkIndex: 0,
      note: 'Patch bump for jose JWT dependency.',
      anchor: computeHunkAnchor(lockFile, 0),
    },
  ];
  const ch4Hunks = [
    {
      file: pruneFile.file,
      hunkIndex: 0,
      note: 'Bounds audit retention window to 1..365 days.',
      anchor: computeHunkAnchor(pruneFile, 0),
    },
  ];

  const chapters: StoryChapter[] = [
    {
      id: 'ch-refresh-rotation',
      key: computeChapterKey(ch1Hunks),
      title: 'Refresh token rotation and replay detection',
      brief:
        'Rotates refresh tokens on every use and revokes the token family if a consumed token is replayed. Verify atomicity between markUsed and insertToken.',
      risk: 'high',
      hunks: ch1Hunks,
    },
    {
      id: 'ch-pkce-verifier',
      key: computeChapterKey(ch2Hunks),
      title: 'PKCE S256 verifier validation',
      brief:
        'Validates RFC 7636 verifier length and compares the base64url SHA-256 digest against the stored challenge. Verify constant-time comparison.',
      risk: 'medium',
      hunks: ch2Hunks,
    },
    {
      id: 'ch-audit-prune',
      key: computeChapterKey(ch4Hunks),
      title: 'Audit log retention helper',
      brief: 'Adds a clamped cutoff helper for pruning expired session audit rows.',
      risk: 'low',
      hunks: ch4Hunks,
    },
    {
      id: 'ch-lockfile-mechanical',
      key: computeChapterKey(ch3Hunks),
      title: 'Lockfile dependency update (jose)',
      brief: 'Mechanical lockfile update bumping jose from 5.9.2 to 5.9.6.',
      risk: 'low',
      suppress: true,
      hunks: ch3Hunks,
    },
  ];

  const rawFindings: Omit<VerifiedFinding, 'fingerprint'>[] = [
    {
      priority: 'P0',
      type: 'logic',
      path: 'src/sessions/refresh.ts',
      line: 26,
      title: 'Non-atomic check-then-mark allows concurrent refresh token replay',
      why: 'Two concurrent requests presenting the same unused refresh token can both pass `session.usedAt !== null` before either calls `markUsed`, issuing two live child tokens without triggering family revocation.',
      fix: 'Replace `markUsed` with an atomic compare-and-set (`markUsedIfUnused(id, now)`) returning a boolean and revoke the family if another request won the race.',
      lens: 'edge-cases',
      check:
        'Verified against store.ts: findByTokenHash and markUsed are separate awaits with no transaction or conditional update.',
    },
    {
      priority: 'P1',
      type: 'logic',
      path: 'src/oauth/pkce.ts',
      line: 13,
      title: 'Non-constant-time comparison on PKCE challenge digest',
      why: 'Using `===` leaks prefix timing on challenge verification when exposed on a high-rate token endpoint.',
      fix: 'Compare UTF-8 buffers of equal length with `node:crypto` `timingSafeEqual`.',
      lens: 'general',
      check: 'Verified: line 13 uses plain string equality directly on the SHA-256 challenge.',
    },
    {
      priority: 'P2',
      type: 'syntax',
      path: 'src/oauth/pkce.ts',
      line: 11,
      title: 'Verifier character set check omitted alongside length bounds',
      why: 'RFC 7636 restricts verifiers to unreserved URI characters (`[A-Za-z0-9._~-]`), not only 43..128 bytes.',
      fix: 'Add `/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)`.',
      lens: 'notes',
      was: 'P1',
      check:
        'Downgraded from P1 to P2: S256 hashing still binds the verifier, so this is a spec hygiene issue rather than a bypass.',
    },
    {
      priority: 'P2',
      type: 'logic',
      path: 'src/sessions/refresh.ts',
      title: 'Missing migration note for existing plaintext refresh tokens',
      why: 'Switching directly from `findByToken` to `findByTokenHash` invalidates all pre-deploy refresh tokens unless a dual-read fallback or rollout note is documented.',
      fix: 'Document forced re-login in release notes or fall back to plaintext lookup during the rollout window.',
      lens: 'integration',
      check: 'Unanchored cross-file concern verified against store.ts signature removal.',
    },
  ];

  if (options.escalateSuppressedChapter) {
    rawFindings.push({
      priority: 'P1',
      type: 'logic',
      path: 'pnpm-lock.yaml',
      line: 412,
      title: 'Integrity mismatch risk on lockfile bump',
      why: 'Lockfile entry updated without matching package.json minimum version constraint.',
      fix: 'Align package.json jose range with 5.9.6.',
      lens: 'integration',
      check: 'Verified against lockfile hunk at line 412.',
    });
  }

  const findings: VerifiedFinding[] = rawFindings.map((f) => ({
    ...f,
    fingerprint: findingFingerprint(f),
  }));

  const prTitle = options.prTitleOverride ?? 'Add rotating refresh-token sessions and PKCE verifier';

  const snapshot: PrSnapshot = {
    pr: {
      owner: 'workos',
      repo: 'authkit-node',
      number: 412,
      title: prTitle,
      body: 'Implements rotating refresh tokens with reuse detection (Fixes #389) and adds RFC 7636 PKCE verifier validation.',
      state: 'open',
      draft: false,
      author: 'mira',
      branch: 'feat/refresh-rotation',
      base: 'main',
      headSha: DEMO_HEAD_SHA_V1,
      additions: 24,
      deletions: 3,
      changedFiles: files.length,
      url: 'https://github.com/workos/authkit-node/pull/412',
      updatedAt: '2026-12-24T14:20:00.000Z',
    },
    files,
    commits: [
      {
        sha: '99887766554433221100ffeeddccbbaa11223344',
        message: 'feat(sessions): hash refresh tokens and revoke family on reuse',
        author: 'mira',
        committedAt: '2026-12-24T13:10:00.000Z',
      },
      {
        sha: DEMO_HEAD_SHA_V1,
        message: 'feat(oauth): add PKCE verifier and audit prune helper',
        author: 'mira',
        committedAt: '2026-12-24T14:15:00.000Z',
      },
    ],
    checks: buildDemoChecksPassing(),
    comments: [
      {
        id: DEMO_THREAD_REFRESH_ID,
        author: 'alex',
        body:
          options.firstCommentOverride ??
          'Should `markUsed` and `insertToken` run in one transaction so a race cannot mint two refresh tokens?',
        createdAt: '2026-12-24T14:25:00.000Z',
        updatedAt: '2026-12-24T14:25:00.000Z',
        path: 'src/sessions/refresh.ts',
        line: 26,
        side: 'RIGHT',
      },
      {
        id: DEMO_THREAD_PKCE_ID,
        author: 'sam',
        body: 'Can we switch this comparison to `timingSafeEqual`?',
        createdAt: '2026-12-24T14:28:00.000Z',
        updatedAt: '2026-12-24T14:28:00.000Z',
        path: 'src/oauth/pkce.ts',
        line: 13,
        side: 'RIGHT',
      },
    ],
    reviews: [
      {
        id: 2001,
        user: 'alex',
        state: 'COMMENTED',
        body: 'Left two inline questions on refresh atomicity and PKCE comparison.',
        submittedAt: '2026-12-24T14:26:00.000Z',
      },
    ],
    resolutionByCommentId: new Map<number, boolean>([
      [DEMO_THREAD_REFRESH_ID, false],
      [DEMO_THREAD_PKCE_ID, false],
    ]),
  };

  const review: ReviewResult = {
    head: DEMO_HEAD_SHA_V1,
    score: 2,
    impact: {
      level: 4,
      band: 'high',
      by: 'signals',
      reasons: [
        {
          signal: 'auth/session',
          detail: 'Touches refresh token storage and OAuth PKCE verification.',
          from: 'signals',
        },
        {
          signal: 'api-contract',
          detail: 'Replaces `SessionStore.findByToken` with `findByTokenHash`.',
          from: 'signals',
        },
      ],
    },
    effort: computeEffort(files),
    verification: {
      reviewedFiles: files.length,
      totalFiles: files.length,
      noiseHunksOmitted: 0,
      appliedRuleSources: ['AGENTS.md', '.greptile/rules.md'],
      cleared: [
        {
          path: 'src/oauth/pkce.ts',
          line: 9,
          title: 'Missing base64url padding strip',
          reason: 'Node createHash("sha256").digest("base64url") already emits unpadded RFC 4648 base64url.',
        },
      ],
    },
    findings,
    sources: ['AGENTS.md', '.greptile/rules.md'],
  };

  const story: StoryDocument = {
    prTitle,
    tldr: 'Adds hashed refresh-token rotation with replay revocation and RFC 7636 PKCE validation, but needs atomic token consumption before merge.',
    verdict: 'risky',
    chapters,
    narratedSha: DEMO_HEAD_SHA_V1,
    droppedRefs: [],
  };

  const recap: RecapDocument = {
    goal: 'Eliminate plaintext refresh token persistence and close #389 by revoking compromised token families on replay while adding PKCE S256 verification.',
    stateOfPlay: {
      done: [
        'Replaced `findByToken` with SHA-256 hash lookup in `SessionStore`',
        'Implemented RFC 7636 verifier length guard and S256 digest check',
        'Bumped `jose` to 5.9.6 in lockfile',
      ],
      wip: [
        'Making `markUsed` + `insertToken` atomic under concurrent refresh traffic',
        'Switching PKCE challenge comparison to `timingSafeEqual`',
      ],
      notStarted: ['Migration note for invalidating legacy plaintext refresh tokens'],
    },
    decisions: [
      {
        decision: 'Revoke the entire token family immediately when any used refresh token is replayed.',
        reason: 'Prevents an attacker and legitimate user from holding parallel valid chains after theft.',
        source: { type: 'issue', ref: '#389' },
        alternativesRuledOut: ['Grace-window reuse (postponed via reuseGraceWindowMs: 0)'],
      },
      {
        decision: 'Store SHA-256 digests instead of raw opaque tokens.',
        reason: 'Read-only database compromise can no longer replay active refresh tokens.',
        source: { type: 'commit', ref: '9988776' },
      },
    ],
    blockers: [
      {
        issue: 'Concurrent refresh requests can both pass `usedAt !== null` check.',
        evidence: 'src/sessions/refresh.ts:26 awaits `markUsed` separately after `findByTokenHash`.',
        type: 'review-question',
      },
    ],
    mentalModel: {
      coreFiles: ['src/sessions/refresh.ts', 'src/sessions/store.ts', 'src/oauth/pkce.ts'],
      touchpoints: ['SessionStore adapters', 'OAuth callback token exchange', 'DEFAULT_AUTH_CONFIG'],
      sketch: 'Client token -> sha256 -> findByTokenHash -> [usedAt? revokeFamily : markUsed -> insertToken]',
    },
    howToHelp: [
      {
        suggestion: 'Approve atomic compare-and-set contract on `SessionStore.markUsedIfUnused`.',
        why: 'Unblocks the P0 race fix and lets Mira add the concurrent refresh regression test.',
      },
      {
        suggestion: 'Confirm whether zero-grace family revocation is safe for mobile retry storms.',
        why: 'DEFAULT_AUTH_CONFIG sets `reuseGraceWindowMs: 0`, which is outside the narrated chapters.',
      },
    ],
  };

  const traces: TraceSessionSummary[] = [
    {
      sessionId: 'sess-demo-412',
      agent: 'claude',
      startedAt: '2026-12-24T12:45:00.000Z',
      endedAt: '2026-12-24T14:12:00.000Z',
      branch: 'feat/refresh-rotation',
      userPrompts: [
        {
          text: 'Implement rotating refresh tokens for #389 using sha256 token hashes and revoke the whole family on reuse.',
          verified: true,
        },
        {
          text: 'Add PKCE S256 verifier validation and clamp audit prune retention between 1 and 365 days.',
          verified: true,
          truncated: false,
        },
        {
          text: 'UNVERIFIED PROMPT THAT MUST NEVER BE DISPLAYED IN UI',
          verified: false,
        },
      ],
    },
  ];

  return { snapshot, review, story, recap, traces };
}

export function createDemoEngines(bundle: DemoFixtureBundle): {
  readonly reviewEngine: ReviewEngineAdapter;
  readonly storyEngine: StoryEngineAdapter;
  readonly recapEngine: RecapEngineAdapter;
} {
  return {
    reviewEngine: {
      async runReview() {
        return bundle.review;
      },
    },
    storyEngine: {
      async generateStory() {
        return bundle.story;
      },
    },
    recapEngine: {
      async generateRecap() {
        return { recap: bundle.recap, traces: bundle.traces };
      },
    },
  };
}
