// Runs install.sh against stub `uname`/`curl`/`sysctl`; nothing is downloaded or installed.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../install.sh', import.meta.url));
const skip = process.platform === 'win32';

function run(os, arch, appleSilicon = '0') {
  const dir = mkdtempSync(join(tmpdir(), 'whatrust-install-'));
  const stub = (name, body) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  stub('uname', `[ "$1" = -s ] && echo ${os} || echo ${arch}`);
  stub('sysctl', `echo ${appleSilicon}`);
  const url = 'https://github.com/evdev/whatRust/releases/download/v9.0.0/whatRust_9.0.0_aarch64.dmg';
  // The API call returns a release with one asset; any download fails.
  stub('curl', `case "$*" in *api.github.com*) echo '{"browser_download_url":"${url}"}' ;; *) echo "download $*" >&2; exit 7 ;; esac`);
  const result = spawnSync('sh', [script], {
    env: { PATH: `${dir}${delimiter}${process.env.PATH}`, HOME: dir, TMPDIR: dir },
    encoding: 'utf8',
  });
  rmSync(dir, { recursive: true, force: true });
  return result;
}

test('install.sh is valid and installs from this fork', { skip }, () => {
  execFileSync('sh', ['-n', script]);
  assert.match(readFileSync(script, 'utf8'), /^REPO="evdev\/whatRust"$/m);
});

test('an Intel Mac is refused instead of given the Apple Silicon image', { skip }, () => {
  const result = run('Darwin', 'x86_64');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Apple Silicon only/);
  assert.doesNotMatch(result.stderr, /download /);
});

test('a Rosetta shell on Apple Silicon still gets the image', { skip }, () => {
  assert.match(run('Darwin', 'x86_64', '1').stderr, /download .*_aarch64\.dmg/);
});

test('an unsupported Linux CPU is refused', { skip }, () => {
  assert.match(run('Linux', 'armv7l').stderr, /No Linux build for armv7l/);
});
