# Installers

The macOS installer is the unsigned [Apple Silicon disk image](https://github.com/evdev/whatRust/releases/download/v0.7.13/whatRust_0.7.13_aarch64.dmg). Open it, drag whatRust into Applications, and
clear the quarantine flag once with
`xattr -dr com.apple.quarantine /Applications/whatRust.app`.

The in-app updater does not install that disk image. It installs
`whatRust_<version>_aarch64.app.tar.gz`, packed from the same `whatRust.app`.
For a macOS release the installer workflow builds that archive with the disk image.
v0.7.4 and v0.7.14 do not include a macOS update.

## Windows installers

The checked-in setup files install version 0.7.13 of this fork for the current Windows user.
Choose `arm64` for a Windows-on-ARM PC or `x64` for an Intel/AMD PC. The
setup executable is unsigned; Windows may ask you to confirm that you trust it.
The wizard offers to install the local transcription tools. ARM64 installs
GenieX CLI and Qwen3-ASR Q8 (about 1.2 GiB total; requires a supported
Snapdragon NPU). x64 installs Cohere Transcribe 2. Existing tools and models are not replaced unless repair or replacement is selected. Silent
installs skip this optional download unless `/TRANSCRIBE` is specified.

When publishing a new build, build the NSIS installer on each target
architecture with `cargo tauri build --bundles nsis` (or provide the matching
`--target`), replace both setup files here, regenerate `SHA256SUMS`, and update
the filenames and hashes in `install.ps1` and the links in the main README in
the same commit. The Windows installer check runs the checked-in installers on
both architectures in GitHub Actions.

Published GitHub Releases are the source for in-app updates. v0.7.4 and v0.7.14 include both
Windows installers and SHA256SUMS but omit macOS. Publishing synchronizes the
available installers, download links and Windows bootstrap hashes to this directory.
