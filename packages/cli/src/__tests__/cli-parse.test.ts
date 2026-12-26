import { describe, expect, it } from 'vitest';
import { classifyCommand, formatConfigPointer, parsePrArg, routeInvocation } from '../cli';

describe('classifyCommand', () => {
  it('recognizes daemon as a subcommand', () => {
    expect(classifyCommand('daemon')).toBe('daemon');
  });

  it('keeps existing subcommands and treats unknown tokens as PR shorthands', () => {
    expect(classifyCommand('review')).toBe('review');
    expect(classifyCommand('config')).toBe('config');
    expect(classifyCommand('cache')).toBe('cache');
    expect(classifyCommand('owner/repo#1')).toBe('pr-shorthand');
    expect(classifyCommand('139')).toBe('pr-shorthand');
    expect(classifyCommand(undefined)).toBe('pr-shorthand');
  });

  it('classifies `config` regardless of subcommand (show/reset route to the same stub)', () => {
    // The subcommand token is the second positional; classifyCommand only sees `config`, so
    // `config`, `config show`, and `config reset` all dispatch to the one pointer stub.
    expect(classifyCommand('config')).toBe('config');
  });
});

describe('formatConfigPointer', () => {
  const base = { url: 'http://localhost:4319/settings', configPath: '/home/dad/.config/diffdad/config.json' };

  it('includes the settings URL and config path when the daemon is up', () => {
    const out = formatConfigPointer({ ...base, daemonUp: true });
    expect(out).toContain('/settings');
    expect(out).toContain(base.configPath);
    expect(out).toContain('opening');
  });

  it('includes the settings URL and config path when the daemon is down', () => {
    const out = formatConfigPointer({ ...base, daemonUp: false });
    expect(out).toContain('/settings');
    expect(out).toContain(base.configPath);
  });

  it('names `dad daemon` and omits the opening copy when the daemon is down', () => {
    const out = formatConfigPointer({ ...base, daemonUp: false });
    expect(out).toContain('dad daemon');
    expect(out).not.toContain('opening');
  });
});

describe('parsePrArg', () => {
  describe('full GitHub URLs', () => {
    it('parses a https URL', () => {
      expect(parsePrArg('https://github.com/octocat/hello/pull/42')).toEqual({
        owner: 'octocat',
        repo: 'hello',
        number: 42,
      });
    });

    it('parses an http URL (case-insensitive)', () => {
      expect(parsePrArg('HTTP://github.com/Octocat/Hello/PULL/7')).toEqual({
        owner: 'Octocat',
        repo: 'Hello',
        number: 7,
      });
    });

    it('tolerates a trailing slash, query string, or fragment', () => {
      expect(parsePrArg('https://github.com/o/r/pull/1/files')).toEqual({ owner: 'o', repo: 'r', number: 1 });
      expect(parsePrArg('https://github.com/o/r/pull/1?diff=split')).toEqual({ owner: 'o', repo: 'r', number: 1 });
      expect(parsePrArg('https://github.com/o/r/pull/1#discussion')).toEqual({ owner: 'o', repo: 'r', number: 1 });
    });

    it('returns null for non-PR github URLs', () => {
      expect(parsePrArg('https://github.com/o/r/issues/1')).toBeNull();
      expect(parsePrArg('https://github.com/o/r')).toBeNull();
    });
  });

  describe('owner/repo#N shorthand', () => {
    it('parses the shorthand', () => {
      expect(parsePrArg('octocat/hello#42')).toEqual({
        owner: 'octocat',
        repo: 'hello',
        number: 42,
      });
    });

    it('rejects extra slashes', () => {
      expect(parsePrArg('octocat/sub/hello#42')).toBeNull();
    });

    it('rejects whitespace inside owner/repo', () => {
      expect(parsePrArg('octo cat/hello#42')).toBeNull();
    });
  });

  describe('bare numbers and bad input', () => {
    it('returns null on a bare number (caller resolves via git remote)', () => {
      expect(parsePrArg('139')).toBeNull();
    });

    it('returns null on empty / whitespace input', () => {
      expect(parsePrArg('')).toBeNull();
      expect(parsePrArg('   ')).toBeNull();
    });

    it('trims surrounding whitespace before parsing', () => {
      expect(parsePrArg('  octocat/hello#42  ')).toEqual({
        owner: 'octocat',
        repo: 'hello',
        number: 42,
      });
    });

    it('returns null for unrelated strings', () => {
      expect(parsePrArg('not-a-pr')).toBeNull();
      expect(parsePrArg('https://gitlab.com/o/r/-/merge_requests/1')).toBeNull();
    });
  });
});

describe('routeInvocation', () => {
  it('defaults bare dad, PR refs, and TUI subcommands to the TUI', () => {
    expect(routeInvocation([])).toEqual({ kind: 'tui', argv: [] });
    expect(routeInvocation(['owner/repo#123'])).toEqual({ kind: 'tui', argv: ['owner/repo#123'] });
    expect(routeInvocation(['139', '--no-ai'])).toEqual({ kind: 'tui', argv: ['139', '--no-ai'] });
    expect(routeInvocation(['demo', '--plain'])).toEqual({ kind: 'tui', argv: ['demo', '--plain'] });
    expect(routeInvocation(['local', '--base', 'main'])).toEqual({ kind: 'tui', argv: ['local', '--base', 'main'] });
    expect(routeInvocation(['config', '--edit'])).toEqual({ kind: 'tui', argv: ['config', '--edit'] });
    expect(routeInvocation(['doctor'])).toEqual({ kind: 'tui', argv: ['doctor'] });
    expect(routeInvocation(['mcp', '--allow-github-writes'])).toEqual({
      kind: 'tui',
      argv: ['mcp', '--allow-github-writes'],
    });
  });

  it('routes `dad review <pr>` to the TUI by stripping `review`', () => {
    expect(routeInvocation(['review', 'owner/repo#123', '--plain'])).toEqual({
      kind: 'tui',
      argv: ['owner/repo#123', '--plain'],
    });
  });

  it('routes `dad web ...` and `--web` anywhere to the legacy browser CLI', () => {
    expect(routeInvocation(['web'])).toEqual({ kind: 'legacy', argv: [] });
    expect(routeInvocation(['web', 'owner/repo#123', '--no-open'])).toEqual({
      kind: 'legacy',
      argv: ['owner/repo#123', '--no-open'],
    });
    expect(routeInvocation(['web', 'config'])).toEqual({ kind: 'legacy', argv: ['config'] });
    expect(routeInvocation(['web', '--help'])).toEqual({ kind: 'legacy', argv: ['--help'] });
    expect(routeInvocation(['--web', '139', '--port=3000'])).toEqual({
      kind: 'legacy',
      argv: ['139', '--port=3000'],
    });
    expect(routeInvocation(['139', '--web'])).toEqual({ kind: 'legacy', argv: ['139'] });
    expect(routeInvocation(['review', '139', '--web'])).toEqual({ kind: 'legacy', argv: ['review', '139'] });
    expect(routeInvocation(['--web', 'web', '139'])).toEqual({ kind: 'legacy', argv: ['139'] });
  });

  it('keeps `dad daemon` and `dad cache` directly on the legacy CLI', () => {
    expect(routeInvocation(['daemon'])).toEqual({ kind: 'legacy', argv: ['daemon'] });
    expect(routeInvocation(['daemon', '--port=4319', '--no-open'])).toEqual({
      kind: 'legacy',
      argv: ['daemon', '--port=4319', '--no-open'],
    });
    expect(routeInvocation(['--no-open', 'daemon', 'status'])).toEqual({
      kind: 'legacy',
      argv: ['--no-open', 'daemon', 'status'],
    });
    expect(routeInvocation(['cache', 'clear'])).toEqual({ kind: 'legacy', argv: ['cache', 'clear'] });
  });

  it('does not treat option values or tokens after `--` as routing commands/flags', () => {
    expect(routeInvocation(['--context', 'web', '139'])).toEqual({
      kind: 'tui',
      argv: ['--context', 'web', '139'],
    });
    expect(routeInvocation(['--context', '--web', '139'])).toEqual({
      kind: 'tui',
      argv: ['--context', '--web', '139'],
    });
    expect(routeInvocation(['--', '--web'])).toEqual({
      kind: 'tui',
      argv: ['--', '--web'],
    });
  });

  it('handles top-level version and help flags', () => {
    expect(routeInvocation(['--version'])).toEqual({ kind: 'version' });
    expect(routeInvocation(['-v'])).toEqual({ kind: 'version' });
    expect(routeInvocation(['-V'])).toEqual({ kind: 'version' });
    expect(routeInvocation(['--help'])).toEqual({ kind: 'help' });
    expect(routeInvocation(['-h'])).toEqual({ kind: 'help' });
    expect(routeInvocation(['help'])).toEqual({ kind: 'help' });
  });
});
