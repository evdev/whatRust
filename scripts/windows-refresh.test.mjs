// Runs the publish step of the Windows refresh from release.yml against a fake `gh`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const job = workflow.slice(workflow.indexOf('\n  publish-windows-refresh:'), workflow.indexOf('\n  sync-windows-refresh:'));
const script = job.slice(job.indexOf('        run: |\n') + '        run: |\n'.length).replace(/^ {10}/gm, '');

// The step needs bash 4 (`mapfile`) and `sha256sum`, as on the Ubuntu runner.
const skip = spawnSync('bash', ['-c', 'type mapfile && type sha256sum']).status !== 0;

const windows = ['x64-setup.exe', 'arm64-setup.exe', 'x64_en-US.msi', 'arm64_en-US.msi'].map(s => `whatRust_9.0.0_${s}`);

test('a refresh that stopped half way can be run again', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'whatrust-refresh-'));
  const release = join(dir, 'release');
  mkdirSync(release);
  mkdirSync(join(dir, 'new-assets'));
  mkdirSync(join(dir, 'bin'));
  for (const name of [...windows, 'whatRust_9.0.0_aarch64.dmg']) writeFileSync(join(release, name), 'old');
  for (const name of windows) writeFileSync(join(dir, 'new-assets', name), 'new');
  execFileSync('sh', ['-c', 'sha256sum -- * > SHA256SUMS'], { cwd: release });
  writeFileSync(join(dir, 'bin/gh'), `#!/bin/sh
case "$1 $2" in
  "api repos/o/r/releases/latest") echo v9.0.0 ;;
  "release download") cp "${release}"/* "$5"/ ;;
  "release upload")
    case "$4" in *arm64-setup.exe) [ -z "$FAIL" ] || exit 1 ;; esac
    cp "$4" "${release}"/ ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`);
  chmodSync(join(dir, 'bin/gh'), 0o755);
  const run = fail => {
    for (const made of ['release-assets', 'verify-assets']) rmSync(join(dir, made), { recursive: true, force: true });
    return spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, GH_REPO: 'o/r', RELEASE_TAG: 'v9.0.0', FAIL: fail },
    });
  };
  try {
    assert.notEqual(run('1').status, 0);
    assert.ok(existsSync(join(release, 'SHA256SUMS')), 'the release keeps its checksums');
    const again = run('');
    assert.equal(again.status, 0, again.stderr);
    execFileSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: release, stdio: 'pipe' });
    for (const name of windows) assert.equal(readFileSync(join(release, name), 'utf8'), 'new');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
