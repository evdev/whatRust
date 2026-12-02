// Copy freshly built installers and synchronize the Windows bootstrap hashes.
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(process.argv[2]);
const cargo = readFileSync(join(root, 'src-tauri/Cargo.toml'), 'utf8');
const version = /^version\s*=\s*"([^"\r\n]+)"/m.exec(cargo)?.[1];
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid package version');
const names = [`whatRust_${version}_arm64-setup.exe`, `whatRust_${version}_x64-setup.exe`,
  `whatRust_${version}_aarch64.dmg`];
const hashes = new Map();
for (const name of names) {
  const file = join(source, name);
  if (!statSync(file).isFile() || !statSync(file).size) throw new Error(`Missing or empty installer: ${name}`);
  hashes.set(name, createHash('sha256').update(readFileSync(file)).digest('hex'));
}
const script = join(root, 'install.ps1');
let bootstrap = readFileSync(script, 'utf8');
for (const name of names.slice(0, 2)) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(name = '${escaped}'\\s+sha256 = ')[0-9a-fA-F]{64}(')`, 'g');
  let count = 0;
  bootstrap = bootstrap.replace(pattern, (_, before, after) => { count++; return before + hashes.get(name) + after; });
  if (count !== 1) throw new Error(`Expected one bootstrap entry for ${name}, found ${count}`);
}
for (const name of names) copyFileSync(join(source, name), join(root, 'installers', name));
writeFileSync(join(root, 'installers/SHA256SUMS'), names.map(name => `${hashes.get(name)}  ${name}\n`).join(''));
writeFileSync(script, bootstrap);
