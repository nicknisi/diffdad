import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const srcDir = fileURLToPath(new URL('.', import.meta.url));

function collectSources(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectSources(join(dir, entry.name), rel));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(rel);
    }
  }
  return out;
}

const IMPORT_SPEC_RE = /\b(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;

function extractImports(content: string): string[] {
  return [...content.matchAll(IMPORT_SPEC_RE)].map((m) => m[1]!);
}

describe('packages/tui Node >= 22 pure ESM boundary', () => {
  const nonTestSources = collectSources(srcDir);

  it('imports only local modules, node:* built-ins, and yaml in review-engine/rules.ts (zero Bun or web/AI frameworks)', () => {
    assert.ok(nonTestSources.includes('tui.ts'));
    assert.ok(nonTestSources.includes('machine.ts'));
    assert.ok(nonTestSources.includes('cli.ts'));
    assert.ok(nonTestSources.includes('review-engine/review.ts'));
    assert.ok(nonTestSources.includes('review-engine/backends.ts'));

    for (const file of nonTestSources) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      for (const spec of extractImports(content)) {
        if (spec === 'yaml' && file === 'review-engine/rules.ts') continue;
        assert.match(spec, /^(\.\.?\/|node:)/, `${file} must not import external or Bun specifier "${spec}"`);
      }
    }
  });

  it('contains zero Bun-only APIs and zero localhost HTTP/SSE server plumbing', () => {
    const forbidden = [
      /\bBun\./,
      /['"]bun:/,
      /['"]hono/,
      /node:http\b/,
      /createServer\s*\(/,
      /\bEventSource\b/,
      /serveStatic/,
    ];
    for (const file of nonTestSources) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      for (const pattern of forbidden) {
        assert.equal(pattern.test(content), false, `${file} matched forbidden pattern ${pattern}`);
      }
    }
  });

  it('keeps review-engine/ host-free and prevents pure core modules from importing interactive/I/O entrypoints', () => {
    const engineFiles = nonTestSources.filter((file) => file.startsWith('review-engine/'));
    assert.ok(engineFiles.length >= 6, 'expected review-engine modules to be scanned');
    for (const file of engineFiles) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      for (const spec of extractImports(content)) {
        if (spec === 'yaml' && file === 'review-engine/rules.ts') continue;
        assert.match(spec, /^(\.\/|node:)/, `${file} must not import outside review-engine/ ("${spec}")`);
      }
    }

    const pureModules = [
      'hash.ts',
      'diff-parser.ts',
      'reanchor.ts',
      'review-round.ts',
      'machine.ts',
      'effort.ts',
      'diff-noise.ts',
      'sanitize.ts',
    ];
    const forbiddenUpward = new Set([
      './tui.ts',
      './cli.ts',
      './mcp.ts',
      './github-sync.ts',
      './dashboard.ts',
      './render.ts',
      './plain.ts',
    ]);
    for (const file of pureModules) {
      if (!nonTestSources.includes(file)) continue;
      const content = readFileSync(join(srcDir, file), 'utf8');
      for (const spec of extractImports(content)) {
        assert.equal(forbiddenUpward.has(spec), false, `pure module ${file} must not import upward module "${spec}"`);
      }
    }
  });

  it('keeps rendered UI and copy modules free of leftover secondlook branding', () => {
    const uiFiles = ['brand.ts', 'pixel-art.ts', 'render.ts', 'plain.ts', 'cli.ts', 'fixture.ts'];
    for (const file of uiFiles) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      // Strip comments so architecture provenance comments do not false-positive; check string literals.
      const withoutComments = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.equal(
        /secondlook/i.test(withoutComments),
        false,
        `${file} must not contain leftover secondlook branding in code or copy`,
      );
    }
  });
});
