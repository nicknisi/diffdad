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
      const imports = [...content.matchAll(/\bfrom\s+'([^']+)'/g)].map((m) => m[1]!);
      for (const spec of imports) {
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
