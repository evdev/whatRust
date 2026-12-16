param([Parameter(Mandatory)][string]$AssetDirectory)

$ErrorActionPreference = 'Stop'

if ($env:RELEASE_TAG -notmatch '^v(\d+\.\d+\.\d+)$') { throw 'Expected a stable release tag such as v0.7.8' }
$version = $Matches[1]
$directory = (Resolve-Path -LiteralPath $AssetDirectory).Path

$status = Get-MpComputerStatus
if (-not $status.AntivirusEnabled -or -not $status.RealTimeProtectionEnabled -or $status.AMRunningMode -ne 'Normal') {
    throw 'Microsoft Defender Antivirus and real-time protection must be active'
}
try {
    Update-MpSignature
} catch {
    $status = Get-MpComputerStatus
    if ($status.AntivirusSignatureAge -ge 2 -or $status.DefenderSignaturesOutOfDate) { throw }
    Write-Warning "Defender could not refresh its security intelligence. Using the recent definitions on the runner. $_"
}
Get-MpComputerStatus | Select-Object AMEngineVersion, AntivirusSignatureVersion,
    AntivirusSignatureLastUpdated | Format-List
Get-MpPreference | Select-Object MAPSReporting, CloudBlockLevel | Format-List

$platform = Join-Path $env:ProgramData 'Microsoft\Windows Defender\Platform'
$scanner = Get-ChildItem $platform -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+(-\d+)?$' } |
    Sort-Object { [version]$_.Name.Split('-')[0] } -Descending |
    ForEach-Object { Join-Path $_.FullName 'MpCmdRun.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } |
    Select-Object -First 1
if (-not $scanner) { $scanner = Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe' }

# The workflow can download staged assets before this script starts.
$started = (Get-Date).AddMinutes(-15)

try {
    $checksums = Get-Content -LiteralPath (Join-Path $directory 'SHA256SUMS')
    $failed = @()
    foreach ($suffix in 'x64-setup.exe', 'arm64-setup.exe', 'x64_en-US.msi', 'arm64_en-US.msi') {
        $name = "whatRust_${version}_$suffix"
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
        throw 'Real-time Defender reported a detection in the release asset directory'
    }
}
