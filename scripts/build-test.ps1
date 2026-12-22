# Build a Windows test app quickly. Not for releases: the release workflow keeps
# the smaller, slower profile in src-tauri/Cargo.toml.
# By default only src-tauri\target\release\whatrust.exe is built. Extra arguments
# go to `cargo tauri build`; use `--bundles nsis` for a setup program.
$ErrorActionPreference = 'Stop'

$settings = @{
    CARGO_PROFILE_RELEASE_LTO           = 'false'
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '16'
    CARGO_PROFILE_RELEASE_INCREMENTAL   = 'true'
}

# Windows ARM64 needs clang on PATH to build ring; LLVM does not add it.
$llvm = Join-Path $env:ProgramFiles 'LLVM\bin'
if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -and
    -not (Get-Command clang.exe -ErrorAction SilentlyContinue) -and
    (Test-Path (Join-Path $llvm 'clang.exe'))) {
    $settings.Path = "$llvm;$env:Path"
}

$arguments = @('tauri', 'build')
if ($args -notcontains '--bundles') { $arguments += '--no-bundle' }
$arguments += $args

# PowerShell keeps environment changes after a script ends, so put them back:
# a later release build in the same window must not pick these up.
$previous = @{}
foreach ($name in $settings.Keys) {
    $previous[$name] = [Environment]::GetEnvironmentVariable($name)
    [Environment]::SetEnvironmentVariable($name, $settings[$name])
}
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    & cargo @arguments
    $code = $LASTEXITCODE
} finally {
    Pop-Location
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name])
    }
}
exit $code
