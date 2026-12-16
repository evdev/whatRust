param([string]$AssetDirectory)

$ErrorActionPreference = 'Stop'

$repo = $env:GITHUB_REPOSITORY
$tag = $env:RELEASE_TAG
if ($AssetDirectory) {
    if (-not $tag) { throw 'A release tag is required when scanning staged assets' }
    $directory = (Resolve-Path -LiteralPath $AssetDirectory).Path
} else {
    $releasePath = if ($tag) { "tags/$tag" } else { 'latest' }
    $response = gh api "repos/$repo/releases/$releasePath"
    if ($LASTEXITCODE -ne 0) { throw "Could not resolve release $releasePath" }
    $release = $response | ConvertFrom-Json
    $tag = $release.tag_name
    $directory = Join-Path $env:RUNNER_TEMP 'whatrust-defender'
    $null = New-Item -ItemType Directory -Path $directory
}
$version = $tag.TrimStart('v')

$status = Get-MpComputerStatus
if (-not $status.AntivirusEnabled -or -not $status.RealTimeProtectionEnabled -or $status.AMRunningMode -ne 'Normal') {
    throw 'Microsoft Defender Antivirus and real-time protection must be active'
}
Update-MpSignature
Get-MpComputerStatus | Select-Object AMEngineVersion, AntivirusSignatureVersion | Format-List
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

function Get-ReleaseAsset($name) {
    $path = Join-Path $directory $name
    if ($AssetDirectory) { return $path }

    $asset = @($release.assets | Where-Object name -ceq $name)
    if ($asset.Count -ne 1) { throw "Expected one release asset named $name" }
    gh api -H 'Accept: application/octet-stream' "repos/$repo/releases/assets/$($asset[0].id)" > $path
    if ($LASTEXITCODE -ne 0 -or (Get-Item -LiteralPath $path).Length -ne $asset[0].size) {
        throw "Incomplete download of $name"
    }
    $path
}

try {
    $checksums = Get-Content (Get-ReleaseAsset 'SHA256SUMS')
    $failed = @()
    foreach ($suffix in 'x64-setup.exe', 'arm64-setup.exe', 'x64_en-US.msi', 'arm64_en-US.msi') {
        $name = "whatRust_${version}_$suffix"
        $path = Get-ReleaseAsset $name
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
