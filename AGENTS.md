# Release and installer updates

When asked to publish or update installers, treat GitHub Releases as the source for the built-in updater. A commit or files under `installers/` alone do not publish an update.

- Match the app version in `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and `src-tauri/tauri.conf.json` to the release tag. Increment the version when requested.
- Publish a stable GitHub Release with the installers and a `SHA256SUMS` covering the exact release assets. Include Windows x64 and ARM64 installers and the macOS disk image and update archive; preserve other supported platform assets when applicable.
- Use the release workflow to build, verify and publish assets. Its release sync workflow verifies release checksums and updates `installers/`, `install.ps1`, and download links. If a release is published separately, verify the sync workflow succeeds or dispatch it for that tag.
- Verify the latest-release API, the required assets and checksums, the installer synchronization run, and the updater's live release lookup. Report any failure or pending step; do not claim an update is available until the release and its checksum file are published.
- Rebuilding installers without publishing a new matching release does not release an update. The installer-build workflow must not replace repository downloads with files that differ from the latest published release.
- Build and test macOS on Apple Silicon only; do not build or require Intel macOS packages for future releases. Leave already published Intel assets intact.
