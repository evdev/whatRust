import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installerNames } from './update-built-installers.mjs';
import { syncRelease } from './sync-github-release.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'whatrust-release-'));
  const source = join(root, 'download');
  mkdirSync(join(root, 'src-tauri'), { recursive: true });
  mkdirSync(join(root, 'installers')); mkdirSync(source);
  writeFileSync(join(root, 'src-tauri/Cargo.toml'), 'version = "0.7.2"\n');
  writeFileSync(join(root, 'README.md'), 'These **0.7.1** installers: whatRust_0.7.1_x64-setup.exe\n');
  writeFileSync(join(root, 'installers/README.md'), 'whatRust_0.7.1_aarch64.dmg install version 0.7.1 of this fork\n');
  writeFileSync(join(root, 'install.ps1'), ['arm64', 'x64'].map(a => `name = 'whatRust_0.7.1_${a}-setup.exe'\nsha256 = '${'0'.repeat(64)}'\n`).join(''));
  const names = [...installerNames('0.7.2').windows, ...installerNames('0.7.2').macos];
  const sums = names.map(name => { const body = Buffer.from(name); writeFileSync(join(source, name), body); return `${createHash('sha256').update(body).digest('hex')}  ${name}`; });
  writeFileSync(join(source, 'SHA256SUMS'), sums.join('\n'));
  return { root, source, names };
}
test('syncs only files verified against the release checksum', () => {
  const {root, source, names} = fixture(); syncRelease(root, source, 'v0.7.2');
  for (const name of names) assert.equal(readFileSync(join(root, 'installers', name), 'utf8'), name);
  assert.match(readFileSync(join(root, 'install.ps1'), 'utf8'), /whatRust_0\.7\.2_arm64-setup\.exe/);
});
test('rejects a mismatched version or modified asset without updating downloads', () => {
  const {root, source, names} = fixture();
  assert.throws(() => syncRelease(root, source, 'v0.7.3'), /does not match/);
  writeFileSync(join(source, names[0]), 'tampered');
  assert.throws(() => syncRelease(root, source, 'v0.7.2'), /Checksum mismatch/);
  assert.match(readFileSync(join(root, 'install.ps1'), 'utf8'), /0\.7\.1/);
});
for (const version of ['0.7.4', '0.7.14']) test(`v${version} synchronizes verified Windows installers without macOS files`, () => {
  const {root, source} = fixture();
  writeFileSync(join(root, 'src-tauri/Cargo.toml'), `version = "${version}"\n`);
  const names = installerNames(version).windows;
  const sums = names.map(name => { const body = Buffer.from(name); writeFileSync(join(source, name), body); return `${createHash('sha256').update(body).digest('hex')}  ${name}`; });
  writeFileSync(join(source, 'SHA256SUMS'), sums.join('\n'));
  syncRelease(root, source, `v${version}`);
  for (const name of names) assert.equal(readFileSync(join(root, 'installers', name), 'utf8'), name);
  assert.equal(readFileSync(join(root, 'installers/SHA256SUMS'), 'utf8').trim().split('\n').length, 2);
});
