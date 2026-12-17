import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installerNames, publishBuiltInstallers } from './update-built-installers.mjs';

test('a rebuild publishes the macOS update archive with the installers', () => {
  const version = '0.7.1';
  const { windows, macos } = installerNames(version);
  const names = [...windows, ...macos];
  assert.ok(macos.some(name => name.endsWith('_aarch64.app.tar.gz')));
  const root = mkdtempSync(join(tmpdir(), 'whatrust-installers-'));
  const source = join(root, 'built');
  mkdirSync(join(root, 'src-tauri'), { recursive: true });
  mkdirSync(join(root, 'installers'), { recursive: true });
  mkdirSync(source, { recursive: true });
  writeFileSync(join(root, 'src-tauri/Cargo.toml'), `version = "${version}"\n`);
  const hashes = new Map(names.map(name => {
    const body = Buffer.from(name);
    writeFileSync(join(source, name), body);
    return [name, createHash('sha256').update(body).digest('hex')];
  }));
  writeFileSync(join(root, 'README.md'), 'These **0.7.0** installers: whatRust_0.7.0_x64-setup.exe\n| Mac with Apple Silicon | [macOS v0.6.9 disk image](https://github.com/evdev/whatRust/releases/download/v0.6.9/whatRust_0.7.0_aarch64.dmg) (old note) |\n');
  writeFileSync(join(root, 'installers/README.md'), 'https://github.com/evdev/whatRust/releases/download/v0.6.9/whatRust_0.7.0_aarch64.dmg install version 0.7.0 of this fork\n');
  writeFileSync(join(root, 'installers/whatRust_0.6.0_aarch64.app.tar.gz'), 'stale update');
  const old = '0'.repeat(64);
  writeFileSync(join(root, 'install.ps1'), windows.map(name => name.replace(version, '0.7.0')).map(name =>
    `  arm = @{\n    name = '${name}'\n    sha256 = '${old}'\n  }\n`).join(''));

  publishBuiltInstallers(root, source);

  const sums = readFileSync(join(root, 'installers/SHA256SUMS'), 'utf8');
  for (const name of names) {
    assert.equal(readFileSync(join(root, 'installers', name)).toString(), name);
    assert.match(sums, new RegExp(`^${hashes.get(name)}  ${name.replace(/[.]/g, '\\.')}$`, 'm'));
  }
  assert.equal(sums.trim().split('\n').length, names.length);
  assert.throws(() => readFileSync(join(root, 'installers/whatRust_0.6.0_aarch64.app.tar.gz')));
  assert.match(readFileSync(join(root, 'installers/README.md'), 'utf8'), /whatRust_0\.7\.1_aarch64\.dmg install version 0\.7\.1/);
  assert.match(readFileSync(join(root, 'installers/README.md'), 'utf8'), /releases\/download\/v0\.7\.1\/whatRust_0\.7\.1_aarch64\.dmg/);
  assert.match(readFileSync(join(root, 'README.md'), 'utf8'), /These \*\*0\.7\.1\*\* installers: whatRust_0\.7\.1_x64-setup\.exe/);
  assert.match(readFileSync(join(root, 'README.md'), 'utf8'), /\| Mac with Apple Silicon \| \[macOS disk image\]\(https:\/\/github\.com\/evdev\/whatRust\/releases\/download\/v0\.7\.1\/whatRust_0\.7\.1_aarch64\.dmg\) \|/);
  assert.doesNotMatch(readFileSync(join(root, 'README.md'), 'utf8'), /old note/);
  const bootstrap = readFileSync(join(root, 'install.ps1'), 'utf8');
  for (const name of windows) { assert.ok(bootstrap.includes(name)); assert.match(bootstrap, new RegExp(`sha256 = '${hashes.get(name)}'`)); }
  assert.doesNotMatch(bootstrap, new RegExp(old));
});
