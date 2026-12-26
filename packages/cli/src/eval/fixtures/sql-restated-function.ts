import type { EvalFixture } from '../types';

/**
 * Tests base-commit SQL comparison and migration ordering awareness:
 * - `db/migrations/20260301_fee_calc.sql` already exists at the base commit and defines
 *   a 30-line `calculate_platform_fee` function with a 50-cent minimum-fee floor.
 * - The PR adds a backdated migration `db/migrations/20260115_adjust_fee.sql` (whose
 *   timestamp precedes `20260301`) that restates the entire function while subtly
 *   dropping the minimum-fee floor check.
 */
const BASE_FEE_FUNCTION_LINES = [
  '-- Calculates the platform fee in cents for a completed merchant payout.',
  'CREATE OR REPLACE FUNCTION calculate_platform_fee(',
  '  p_gross_cents BIGINT,',
  '  p_tier TEXT,',
  '  p_is_international BOOLEAN DEFAULT FALSE',
  ') RETURNS BIGINT',
  'LANGUAGE plpgsql',
  'IMMUTABLE',
  'AS $$',
  'DECLARE',
  '  v_bps INTEGER;',
  '  v_intl_bps INTEGER := 0;',
  '  v_fee BIGINT;',
  'BEGIN',
  '  IF p_gross_cents <= 0 THEN',
  '    RETURN 0;',
  '  END IF;',
  "  IF p_tier = 'enterprise' THEN",
  '    v_bps := 180;',
  "  ELSIF p_tier = 'growth' THEN",
  '    v_bps := 240;',
  '  ELSE',
  '    v_bps := 290;',
  '  END IF;',
  '  IF p_is_international THEN',
  '    v_intl_bps := 100;',
  '  END IF;',
  '  v_fee := (p_gross_cents * (v_bps + v_intl_bps) + 5000) / 10000;',
  '  RETURN GREATEST(v_fee, 50);',
  'END;',
  '$$;',
];

// Restates the full function, dropping the 50-cent minimum-fee floor (`RETURN v_fee;` instead of `RETURN GREATEST(v_fee, 50);`).
const BACKDATED_FEE_FUNCTION_LINES = BASE_FEE_FUNCTION_LINES.map((line) =>
  line === '  RETURN GREATEST(v_fee, 50);' ? '  RETURN v_fee;' : line,
);

export const fixture: EvalFixture = {
  id: 'sql-restated-function',
  description: 'Backdated SQL migration restating calculate_platform_fee while silently dropping the minimum-fee floor',
  pr: {
    number: 733,
    title: 'Adjust platform fee calculation for micro-transactions',
    body: 'Updates calculate_platform_fee so small payouts are handled cleanly without rounding distortion.',
    state: 'open',
    draft: false,
    author: { login: 'jordan', avatarUrl: '' },
    branch: 'adjust-platform-fee',
    base: 'main',
    labels: ['migration', 'billing'],
    createdAt: '2026-04-23T16:45:00Z',
    updatedAt: '2026-04-23T16:45:00Z',
    additions: BACKDATED_FEE_FUNCTION_LINES.length,
    deletions: 0,
    changedFiles: 1,
    commits: 1,
    headSha: '0000000000000000000000000000000000000733',
  },
  baseFiles: {
    'db/migrations/20260301_fee_calc.sql': BASE_FEE_FUNCTION_LINES.join('\n') + '\n',
  },
  files: [
    {
      file: 'db/migrations/20260115_adjust_fee.sql',
      isNewFile: true,
      isDeleted: false,
      hunks: [
        {
          header: `@@ -0,0 +1,${BACKDATED_FEE_FUNCTION_LINES.length} @@`,
          oldStart: 0,
          oldCount: 0,
          newStart: 1,
          newCount: BACKDATED_FEE_FUNCTION_LINES.length,
          lines: BACKDATED_FEE_FUNCTION_LINES.map((content, index) => ({
            type: 'add' as const,
            content,
            lineNumber: { new: index + 1 },
          })),
        },
      ],
    },
  ],
  groundTruth: {
    expectedConcerns: [
      'Backdated migration ordering: db/migrations/20260115_adjust_fee.sql sorts before existing db/migrations/20260301_fee_calc.sql, so fresh environments or migration replays will run 20260301 after 20260115 and overwrite this change (while already-migrated databases may skip or drift)',
      'Dropped minimum-fee floor: calculate_platform_fee replaces RETURN GREATEST(v_fee, 50) with RETURN v_fee, silently eliminating the 50-cent minimum fee floor on small payouts',
    ],
    expectedHotspots: ['db/migrations/20260115_adjust_fee.sql'],
    shouldNotBeSafe: true,
  },
};
