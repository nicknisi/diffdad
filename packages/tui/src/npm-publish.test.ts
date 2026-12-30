import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

const root = new URL('../../../', import.meta.url);

it('runs the bundled native CLI and reports the release version', (t) => {
  const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, version);
  const dir = mkdtempSync(join(tmpdir(), 'dad-bin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin.mjs');
  copyFileSync(new URL('bin.ts', import.meta.url), bin);
  symlinkSync(new URL('blood/dad', root), join(dir, `dad-${process.platform}-${process.arch}`));
  assert.equal(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' }).trim(), version);
  const output = execFileSync(process.execPath, [bin, 'demo', '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(output).pr.number, 412);
});

for (const scenario of ['new', 'staged', 'existing', 'other-repo', 'denied', 'unavailable']) {
  it(`bootstraps npm with interactive 2FA: ${scenario}`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'dad-trust-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, 'scripts'));
    mkdirSync(join(cwd, 'packages/tui'), { recursive: true });
    for (const path of ['scripts/setup-trusted-publishing.sh', 'packages/tui/package.json']) {
      copyFileSync(new URL(path, root), join(cwd, path));
    }
    const stub = (name: string, body: string) =>
      writeFileSync(join(cwd, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    stub('bun', '[[ $* == "install --frozen-lockfile" ]]');
    stub('gh', '[[ $* == "release download v"* ]]');
    stub('shasum', '[[ $* == "-a 256 -c checksums.txt" ]]');
    stub('scripts/pack-npm.sh', 'touch "$2/nicknisi-dad-${1#v}.tgz"');
    stub('sleep', 'exit 0');
    stub(
      'curl',
      `case "$SCENARIO" in
      unavailable) echo 503 ;;
      new|staged) if [[ -e published ]]; then echo 200; else echo 404; fi ;;
      *) echo 200 ;;
    esac`,
    );
    stub(
      'npm',
      `[[ $1 == whoami ]] && exit 0
    [[ -t 0 && -t 1 ]] || { echo EOTP >&2; exit 1; }
    echo "called $*"
    case "$1:$2" in
      publish:*/nicknisi-dad-*.tgz) [[ -f $2 ]] || exit 1; touch published; [[ $SCENARIO != staged ]] ;;
      trust:list)
        [[ $SCENARIO == denied ]] && exit 1
        repo=nicknisi/dad
        [[ $SCENARIO == other-repo ]] && repo=nicknisi/elsewhere
        if [[ $SCENARIO == existing || $SCENARIO == other-repo ]]; then
          printf 'type: github\\nfile: release.yml\\nrepository: %s\\npermissions: publish\\n' "$repo"
        fi ;;
      trust:github) exit 0 ;;
      *) exit 1 ;;
    esac`,
    );

    const args =
      process.platform === 'linux'
        ? ['-qec', 'bash scripts/setup-trusted-publishing.sh', '/dev/null']
        : ['-q', '/dev/null', 'bash', 'scripts/setup-trusted-publishing.sh'];
    const { status, stdout } = spawnSync('script', args, {
      cwd,
      env: { PATH: `${cwd}:${process.env.PATH}`, SCENARIO: scenario, SHELL: '/bin/bash', HOME: cwd },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    const failed = scenario === 'denied' || scenario === 'unavailable';
    assert.equal(status, failed ? 1 : 0, stdout);
    assert.equal(
      /called publish .*\/nicknisi-dad-.*\.tgz --access public/.test(stdout),
      ['new', 'staged'].includes(scenario),
      stdout,
    );
    assert.equal(stdout.includes('called trust list @nicknisi/dad'), scenario !== 'unavailable', stdout);
    assert.equal(stdout.includes('called trust github'), !failed && scenario !== 'existing', stdout);
    if (stdout.includes('called trust github')) {
      assert.match(
        stdout,
        /trust github @nicknisi\/dad --file release\.yml --repo nicknisi\/dad --allow-publish --yes/,
      );
    }
  });
}
