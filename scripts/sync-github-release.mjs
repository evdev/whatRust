// Verify the released files against SHA256SUMS before updating the repository downloads.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installerNames, publishBuiltInstallers } from './update-built-installers.mjs';

export function syncRelease(root, source, tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('Expected a stable version tag');
  const version = tag.slice(1);
  const cargo = readFileSync(join(root, 'src-tauri/Cargo.toml'), 'utf8');
  const configured = /^version\s*=\s*"([^"\r\n]+)"/m.exec(cargo)?.[1];
  if (configured !== version) throw new Error(`Release ${tag} does not match the current app version ${configured}`);
  const { windows, macos } = installerNames(version);
  const sums = readFileSync(join(source, 'SHA256SUMS'), 'utf8');
  const windowsOnly = tag === 'v0.7.4' || tag === 'v0.7.14';
  for (const name of [...windows, ...(windowsOnly ? [] : macos)]) {
    const entries = sums.split(/\r?\n/).map(line => /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)).filter(m => m && m[2] === name);
    if (entries.length !== 1) throw new Error(`Release must have one checksum for ${name}`);
    const hash = createHash('sha256').update(readFileSync(join(source, name))).digest('hex');
    if (hash !== entries[0][1].toLowerCase()) throw new Error(`Checksum mismatch for ${name}`);
  }
  publishBuiltInstallers(root, source, { windowsOnly });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncRelease(resolve('.'), resolve(process.argv[2]), process.argv[3]);
}
