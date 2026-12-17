// Copy freshly built installers into installers/ and refresh SHA256SUMS.
// The macOS .app.tar.gz is the file the in-app updater installs. It is required
// here so a rebuild cannot publish a new disk image without that archive.
import { createHash } from 'node:crypto';
import { copyFileSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function installerNames(version) {
  return {
    windows: [`whatRust_${version}_arm64-setup.exe`, `whatRust_${version}_x64-setup.exe`],
    macos: [`whatRust_${version}_aarch64.dmg`, `whatRust_${version}_aarch64.app.tar.gz`],
  };
}

function findFiles(dir, wanted) {
  const matches = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) matches.push(...findFiles(path, wanted));
    else if (entry.isFile() && entry.name === wanted) matches.push(path);
  }
  return matches;
}

export function publishBuiltInstallers(rootDir, sourceDir, { windowsOnly = false } = {}) {
  const cargo = readFileSync(join(rootDir, 'src-tauri/Cargo.toml'), 'utf8');
  const version = /^version\s*=\s*"([^"\r\n]+)"/m.exec(cargo)?.[1];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid package version');
  const { windows, macos } = installerNames(version);
  const names = [...windows, ...(windowsOnly ? [] : macos)];
  const hashes = new Map();
  const files = new Map();
  for (const name of names) {
    const matches = findFiles(sourceDir, name);
    if (matches.length !== 1 || !statSync(matches[0]).size) {
      throw new Error(`Expected exactly one nonempty installer: ${name}`);
    }
    const file = matches[0];
    files.set(name, file);
    hashes.set(name, createHash('sha256').update(readFileSync(file)).digest('hex'));
  }
  const script = join(rootDir, 'install.ps1');
  let bootstrap = readFileSync(script, 'utf8');
  for (const [index, arch] of ['arm64', 'x64'].entries()) {
    const name = windows[index];
    const pattern = new RegExp(`(name = ')whatRust_\\d+\\.\\d+\\.\\d+_${arch}-setup\\.exe('\\s+sha256 = ')[0-9a-fA-F]{64}(')`, 'g');
    let count = 0;
    bootstrap = bootstrap.replace(pattern, (_, before, middle, after) => {
      count++;
      return before + name + middle + hashes.get(name) + after;
    });
    if (count !== 1) throw new Error(`Expected one bootstrap entry for ${arch}, found ${count}`);
  }
  const installers = join(rootDir, 'installers');
  for (const name of names) copyFileSync(files.get(name), join(installers, name));
  const keep = new Set([...names, 'README.md', 'SHA256SUMS']);
  for (const entry of readdirSync(installers)) {
    if (keep.has(entry)) continue;
    if (/\.(exe|dmg|tar\.gz|msi|AppImage|deb|flatpak|rpm)$/i.test(entry)) unlinkSync(join(installers, entry));
  }
  writeFileSync(join(installers, 'SHA256SUMS'), names.map(name => `${hashes.get(name)}  ${name}\n`).join(''));
  writeFileSync(script, bootstrap);
  const readme = join(rootDir, 'README.md');
  let docs = readFileSync(readme, 'utf8');
  docs = docs.replace(/whatRust_\d+\.\d+\.\d+_(x64-setup\.exe|arm64-setup\.exe|aarch64\.dmg)/g, (match, suffix) => windowsOnly && suffix === 'aarch64.dmg' ? match : `whatRust_${version}_${suffix}`);
  if (!windowsOnly) {
    docs = docs.replace(/^\| Mac with Apple Silicon \| .*?\((https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/releases\/download\/)v\d+\.\d+\.\d+\/whatRust_\d+\.\d+\.\d+_aarch64\.dmg\).*?\|(?=\r?$)/m,
      (_, prefix) => `| Mac with Apple Silicon | [macOS disk image](${prefix}v${version}/whatRust_${version}_aarch64.dmg) |`);
  }
  docs = docs.replace(/(These \*\*)\d+\.\d+\.\d+(\*\* installers)/, `$1${version}$2`);
  writeFileSync(readme, docs);
  const installerReadme = join(installers, 'README.md');
  let installerDocs = readFileSync(installerReadme, 'utf8');
  if (!windowsOnly) {
    installerDocs = installerDocs.replace(/(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/releases\/download\/)v\d+\.\d+\.\d+\/whatRust_\d+\.\d+\.\d+_aarch64\.dmg/g,
      (_, prefix) => `${prefix}v${version}/whatRust_${version}_aarch64.dmg`);
    installerDocs = installerDocs.replace(/whatRust_\d+\.\d+\.\d+_aarch64\.dmg/g, `whatRust_${version}_aarch64.dmg`);
  }
  installerDocs = installerDocs.replace(/(install version )\d+\.\d+\.\d+( of this fork)/, `$1${version}$2`);
  writeFileSync(installerReadme, installerDocs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const source = process.argv[2];
  if (!source) throw new Error('Usage: node scripts/update-built-installers.mjs <built-installers-dir>');
  publishBuiltInstallers(root, resolve(source));
}
