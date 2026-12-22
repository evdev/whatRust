#!/usr/bin/env bash
# Build a macOS test app quickly. Not for releases: the release workflow keeps
# the smaller, slower profile in src-tauri/Cargo.toml.
# Extra arguments go to `cargo tauri build`.
set -euo pipefail
cd "$(dirname "$0")/.."

export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
export CARGO_PROFILE_RELEASE_LTO=false
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
export CARGO_PROFILE_RELEASE_INCREMENTAL=true

exec cargo tauri build --bundles app "$@"
