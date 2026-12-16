$ErrorActionPreference = 'Stop'

$tag = $env:RELEASE_TAG
if (-not $tag) {
    $tag = gh api "repos/$env:GITHUB_REPOSITORY/releases/latest" --jq .tag_name
    if ($LASTEXITCODE -ne 0 -or -not $tag) { throw 'Could not resolve the latest release' }
}

$status = Get-MpComputerStatus
$status | Select-Object AMRunningMode, AntivirusEnabled, RealTimeProtectionEnabled,
    AMEngineVersion, AntivirusSignatureVersion | Format-List
if (-not $status.AntivirusEnabled -or $status.AMRunningMode -ne 'Normal') {
    throw 'Microsoft Defender Antivirus is not active on this runner'
}
$platform = Join-Path $env:ProgramData 'Microsoft\Windows Defender\Platform'
$scanner = Get-ChildItem $platform -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+(-\d+)?$' } |
    Sort-Object { [version]$_.Name.Split('-')[0] } -Descending |
    ForEach-Object { Join-Path $_.FullName 'MpCmdRun.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } |
    Select-Object -First 1
if (-not $scanner) { $scanner = Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe' }

$directory = Join-Path $env:RUNNER_TEMP 'whatrust-defender'
$started = Get-Date
try {
    gh release download $tag --repo $env:GITHUB_REPOSITORY --dir $directory `
        --pattern SHA256SUMS --pattern '*-setup.exe' --pattern '*.msi'
    if ($LASTEXITCODE -ne 0) { throw "Could not download the Windows packages for $tag" }

    $checksums = Get-Content (Join-Path $directory 'SHA256SUMS')
    $failed = @()
    foreach ($suffix in 'x64-setup.exe', 'arm64-setup.exe', 'x64_en-US.msi', 'arm64_en-US.msi') {
        $name = "whatRust_$($tag.TrimStart('v'))_$suffix"
        $path = Join-Path $directory $name
        $entry = $checksums | Where-Object { $_ -match "^([a-fA-F0-9]{64})  $([regex]::Escape($name))$" }
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
        if (@($entry).Count -ne 1 -or $hash -ne $entry.Substring(0, 64)) {
            throw "Release checksum missing or mismatched for $name"
        }
        $signature = Get-AuthenticodeSignature -LiteralPath $path
        Write-Host "$name SHA-256 $hash | Authenticode $($signature.Status)"
        & $scanner -Scan -ScanType 3 -File $path -DisableRemediation
        if ($LASTEXITCODE -ne 0) {
            $failed += "$name (exit $LASTEXITCODE)"
        }
    }
    if ($failed.Count) { throw "Defender reported a detection or a scan error for $($failed -join ', ')" }
} finally {
    $events = Get-WinEvent -FilterHashtable @{
        LogName = 'Microsoft-Windows-Windows Defender/Operational'
        StartTime = $started
        Id = 1116, 1117
    } -ErrorAction SilentlyContinue
    $detections = $events | Where-Object { $_.Message -like "*$directory*" }
    if ($detections) {
        $detections | Select-Object TimeCreated, Id, Message | Format-List
        throw 'Real-time Defender reported a detection in the release download directory'
    }
}
