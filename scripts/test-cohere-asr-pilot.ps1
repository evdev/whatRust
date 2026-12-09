#Requires -Version 7.0
# Runs the opted-in Windows ARM64 smoke build without importing a WhatsApp account.
# Each fixture entry needs name, voice, voiceReference, video, videoReference,
# and optionally measureCpuGate for a 30-second voice note.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Python,
    [Parameter(Mandatory)][string]$Model,
    [Parameter(Mandatory)][string]$EncoderGraph,
    [Parameter(Mandatory)][string]$Fixtures,
    [Parameter(Mandatory)][string]$ReportDirectory,
    [Parameter(Mandatory)][string]$CacheDirectory,
    [ValidateSet('qnn', 'cpu')][string[]]$Providers = @('qnn', 'cpu'),
    [switch]$RequireCacheHit,
    [switch]$DisableCache,
    [ValidateRange(1, 128)][int]$Threads = 8,
    [ValidateRange(1, 120)][double]$CpuGateSeconds = 15
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$app = (Resolve-Path -LiteralPath (Join-Path $repo 'src-tauri/target/debug/whatrust.exe')).Path
$pilotScript = Join-Path $PSScriptRoot 'cohere-asr-pilot.py'
$fixtureFile = (Resolve-Path -LiteralPath $Fixtures).Path
$fixtureDir = Split-Path -Parent $fixtureFile
$cases = @(Get-Content -LiteralPath $fixtureFile -Raw | ConvertFrom-Json)
if (-not $cases.Count) { throw 'The fixture manifest is empty' }
if ($RequireCacheHit -and $DisableCache) { throw 'Cache verification requires an enabled cache' }
$reports = [IO.Path]::GetFullPath($ReportDirectory)
if (Test-Path -LiteralPath $reports) { throw 'Use a fresh report directory for each benchmark' }
New-Item -ItemType Directory -Path $reports | Out-Null
$cache = [IO.Path]::GetFullPath($CacheDirectory)
$pythonPath = (Resolve-Path -LiteralPath $Python).Path
$modelPath = (Resolve-Path -LiteralPath $Model).Path
$encoderPath = (Resolve-Path -LiteralPath $EncoderGraph).Path

function Assert-GenieXClosed {
    if (Get-Process -Name geniex -ErrorAction SilentlyContinue) {
        throw 'GenieX was running during the benchmark'
    }
}

function Resolve-FixtureFile([string]$Path) {
    if (-not [IO.Path]::IsPathRooted($Path)) { $Path = Join-Path $fixtureDir $Path }
    (Resolve-Path -LiteralPath $Path).Path
}

$results = foreach ($provider in $Providers) {
    foreach ($case in $cases) {
        if ($case.name -notmatch '^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$') { throw "Invalid fixture name: $($case.name)" }
        $name = "$provider-$($case.name)"
        $report = Join-Path $reports "$name.json"
        if (Test-Path -LiteralPath $report) { throw "Duplicate fixture or provider: $name" }
        $start = [Diagnostics.ProcessStartInfo]::new($app)
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
        $settings = @{
            WHATRUST_SMOKE = '1'
            WHATRUST_ASR_SMOKE = '1'
            WHATRUST_COHERE_ASR_PILOT = '1'
            WHATRUST_ASR_TEST_WAV = (Resolve-FixtureFile $case.voice)
            WHATRUST_ASR_TEST_VIDEO = (Resolve-FixtureFile $case.video)
            WHATRUST_ASR_VOICE_REFERENCE = (Resolve-FixtureFile $case.voiceReference)
            WHATRUST_ASR_VIDEO_REFERENCE = (Resolve-FixtureFile $case.videoReference)
            WHATRUST_COHERE_PYTHON = $pythonPath
            WHATRUST_COHERE_SCRIPT = $pilotScript
            WHATRUST_COHERE_MODEL = $modelPath
            WHATRUST_COHERE_THREADS = "$Threads"
            WHATRUST_COHERE_LOG_DIR = (Join-Path $reports $name)
            WHATRUST_SMOKE_REPORT = $report
        }
        foreach ($key in @('WHATRUST_COHERE_ENCODER_GRAPH', 'WHATRUST_COHERE_QNN_FRAMES', 'WHATRUST_COHERE_CACHE_DIR', 'WHATRUST_ASR_EXPECT_MISSING')) {
            $start.EnvironmentVariables.Remove($key)
        }
        if ($provider -eq 'qnn') {
            $settings.WHATRUST_COHERE_ENCODER_GRAPH = $encoderPath
            $settings.WHATRUST_COHERE_QNN_FRAMES = '3008'
            if (-not $DisableCache) { $settings.WHATRUST_COHERE_CACHE_DIR = $cache }
        }
        foreach ($key in $settings.Keys) { $start.EnvironmentVariables[$key] = $settings[$key] }

        Assert-GenieXClosed
        $process = [Diagnostics.Process]::Start($start)
        $pidOfTest = $process.Id
        Write-Host "Running $name in whatRust PID $pidOfTest"
        try {
            $deadline = [DateTime]::UtcNow.AddMinutes(5)
            while (-not $process.WaitForExit(250)) {
                Assert-GenieXClosed
                if ([DateTime]::UtcNow -ge $deadline) { throw "Timed out waiting for $name" }
            }
            Assert-GenieXClosed
            $exitCode = $process.ExitCode
        } finally {
            if (-not $process.HasExited) { $process.Kill($true); $process.WaitForExit() }
            $process.Dispose()
        }
        $sample = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
        $cacheHit = $null
        if ($provider -eq 'qnn' -and $RequireCacheHit) {
            $cacheHit = $sample.cohere_startup.compiled_cache -eq 'hit' -and
                $sample.cohere_profile.qnn_context_load_events -gt 0
        }
        $gate = $null
        if ($provider -eq 'cpu' -and $case.measureCpuGate) {
            $gate = $sample.transcription_checks.voice -and
                $sample.transcription_timings.noteMs -gt 0 -and
                $sample.transcription_timings.noteMs -le 1000 * $CpuGateSeconds
        }
        [pscustomobject]@{
            fixture = $case.name; provider = $provider; process_id = $pidOfTest
            exit_code = $exitCode; passed = ($exitCode -eq 0 -and $sample.passed -and $cacheHit -ne $false)
            cache_hit_verified = $cacheHit
            cpu_gate_passed = $gate; report = $sample
        }
    }
}

$gated = @($results | Where-Object { $null -ne $_.cpu_gate_passed })
$summary = [pscustomobject]@{
    cpu_gate_seconds = $CpuGateSeconds
    cpu_gate_passed = if ($gated.Count) { -not ($gated.cpu_gate_passed -contains $false) } else { $null }
    cases = @($results)
}
$summary | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $reports 'summary.json') -Encoding utf8
$summary
if ($results.passed -contains $false) { exit 1 }
