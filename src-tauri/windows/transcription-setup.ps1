param([ValidateSet('arm64', 'x64')][string]$Architecture = 'arm64', [string]$HelperDir = $PSScriptRoot, [ValidateSet('nano', 'full')][string]$ModelPreference = 'nano', [switch]$ReplaceCohere)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$model = 'ggml-org/Qwen3-ASR-0.6B-GGUF:Q8_0'
$modelRepo = 'ggml-org/Qwen3-ASR-0.6B-GGUF'

function Find-GenieX {
  $paths = @(
    (Join-Path $env:LOCALAPPDATA 'GenieX CLI\geniex.exe'),
    (Join-Path $env:ProgramFiles 'GenieX CLI\geniex.exe')
  )
  $found = Get-Command geniex.exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $paths += $found.Source }
  foreach ($path in $paths) { if (Test-Path -LiteralPath $path -PathType Leaf) { return $path } }
  return $null
}

function Find-InstalledProgram($name) {
  $keys = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')
  return @(Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq $name }).Count -gt 0
}

function Get-VerifiedInstaller($url, $sha256, $destination) {
  Write-Output "Downloading $([IO.Path]::GetFileName($destination))..."
  Invoke-WebRequest -Uri $url -OutFile $destination -UseBasicParsing
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $destination).Hash
  if ($actual -ne $sha256) { throw 'The transcription installer checksum did not match; it was not run.' }
}

function Has-Q8Model($exe) {
  $json = & $exe --skip-update list --format json | Out-String
  if ($LASTEXITCODE -ne 0) { throw 'The installed GenieX CLI did not list its models. Update GenieX manually and retry in whatRust settings.' }
  # Wrapping the JSON preserves an empty or single-element array in both
  # Windows PowerShell 5.1 and PowerShell 7.
  try { $models = (ConvertFrom-Json -InputObject ('{"models":' + $json + '}')).models } catch { throw 'The installed GenieX CLI returned an incompatible model list. Update it manually.' }
  if ($models -isnot [array]) { throw 'The installed GenieX CLI returned an incompatible model list. Update it manually.' }
  foreach ($entry in $models) {
    if ($entry.name -eq $modelRepo -and @($entry.precisions) -contains 'Q8_0') { return $true }
  }
  return $false
}

function Install-Q8Model($exe) {
  & $exe --skip-update pull $model --model-type vlm
  if ($LASTEXITCODE -ne 0 -or -not (Has-Q8Model $exe)) { throw 'Qwen3-ASR Q8 download failed. Retry in whatRust Settings > Transcription.' }
}

function Test-GenieXNpu($exe) {
  # Run a short, local audio inference so a blocked DLL is detected during setup.
  $base = Join-Path $env:TEMP ('whatrust-npu-test-' + [guid]::NewGuid().ToString('N'))
  $wav = $base + '.wav'
  $output = $base + '.out'
  $errors = $base + '.err'
  $process = $null
  try {
    $stream = [IO.File]::OpenWrite($wav)
    $writer = New-Object IO.BinaryWriter($stream)
    try {
      $writer.Write([Text.Encoding]::ASCII.GetBytes('RIFF'))
      $writer.Write([uint32]32036)
      $writer.Write([Text.Encoding]::ASCII.GetBytes('WAVEfmt '))
      $writer.Write([uint32]16); $writer.Write([uint16]1); $writer.Write([uint16]1)
      $writer.Write([uint32]16000); $writer.Write([uint32]32000)
      $writer.Write([uint16]2); $writer.Write([uint16]16)
      $writer.Write([Text.Encoding]::ASCII.GetBytes('data'))
      $writer.Write([uint32]32000); $writer.Write((New-Object byte[] 32000))
    } finally { $writer.Dispose() }
    $prompt = 'Transcribe the speech exactly. "' + $wav + '"'
    $args = @('--skip-update', 'infer', $model, '--compute', 'npu', '--max-tokens', '32', '--prompt', ('"' + $prompt.Replace('"', '\"') + '"'))
    $process = Start-Process -FilePath $exe -ArgumentList $args -WindowStyle Hidden -RedirectStandardOutput $output -RedirectStandardError $errors -PassThru
    # Keep the process handle open so Windows PowerShell can read ExitCode.
    $null = $process.Handle
    if (-not $process.WaitForExit(180000)) { $process.Kill(); $process.WaitForExit(); return $false }
    return $process.ExitCode -eq 0
  } catch { Write-Verbose "NPU test failed: $($_.Exception.Message)"; return $false }
  finally {
    foreach ($path in @($wav, $output, $errors)) { Remove-Item -LiteralPath $path -ErrorAction SilentlyContinue }
    if ($process) { $process.Dispose() }
  }
}

function Has-NvidiaGpu {
  try { return [bool](Get-CimInstance Win32_VideoController -ErrorAction Stop | Where-Object { $_.PNPDeviceID -match '^PCI\\VEN_10DE' }) }
  catch { Write-Host "Could not detect an NVIDIA GPU: $($_.Exception.Message)"; return $false }
}

function Install-CudaRuntime($Bundle, $Manifest, $HelperDirectory, $Kind) {
  $cudaRoot = Join-Path $Bundle 'cuda-python'
  $site = Join-Path $cudaRoot 'Lib\site-packages'
  $downloads = Join-Path $Bundle 'setup-downloads'
  Copy-Item -LiteralPath (Join-Path $Bundle 'python') -Destination $cudaRoot -Recurse
  foreach ($wheel in $Manifest.cuda_wheels) {
    $archive = Join-Path $downloads $wheel.name
    Get-VerifiedInstaller $wheel.url $wheel.sha256 $archive
    $zipFile = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
      $sitePrefix = [IO.Path]::GetFullPath($site).TrimEnd('\') + '\'
      foreach ($entry in $zipFile.Entries) {
        $target = [IO.Path]::GetFullPath((Join-Path $site $entry.FullName))
        if (-not $target.StartsWith($sitePrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe CUDA wheel path.' }
        if ($entry.FullName.EndsWith('/')) { New-Item -ItemType Directory -Force -Path $target | Out-Null; continue }
        New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
      }
    } finally { $zipFile.Dispose() }
    Remove-Item -LiteralPath $archive -Force
  }
  & (Join-Path $cudaRoot 'python.exe') -I (Join-Path $HelperDirectory 'cohere-setup.py') --root $Bundle --helper-dir $HelperDirectory --verify-cuda $Kind
  if ($LASTEXITCODE -ne 0) { throw 'CUDA did not pass its model inference test.' }
}

function Select-CudaRuntime($Bundle, $Manifest, $HelperDirectory, $Kind) {
  if (-not (Has-NvidiaGpu)) { return $false }
  try {
    Write-Host 'NVIDIA GPU detected; downloading and testing optional CUDA acceleration...'
    Install-CudaRuntime $Bundle $Manifest $HelperDirectory $Kind | Out-Host
    return $true
  } catch {
    Write-Host "CUDA setup failed; keeping the existing transcription backend: $($_.Exception.Message)"
    return $false
  }
}

function Publish-CohereConfig($config, $json, $existingHash) {
  $stagedConfig = $config + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  $backupConfig = $stagedConfig + '.bak'
  try {
    [IO.File]::WriteAllText($stagedConfig, $json, (New-Object Text.UTF8Encoding($false)))
    if ($existingHash) {
      if (-not (Test-Path -LiteralPath $config -PathType Leaf) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $config).Hash -ne $existingHash) { throw 'Cohere configuration changed during setup; retry.' }
      [IO.File]::Replace($stagedConfig, $config, $backupConfig)
    } else {
      [IO.File]::Move($stagedConfig, $config)
    }
  } finally { Remove-Item -LiteralPath $stagedConfig, $backupConfig -Force -ErrorAction SilentlyContinue }
}

# Remove every bundle except the configured one: replaced setups and staging
# left by an interrupted run. The caller holds the setup lock. Nothing is removed
# when the configuration cannot be understood.
function Remove-UnusedCohereBundles($base, $config) {
  $keep = $null
  if (Test-Path -LiteralPath $config -PathType Leaf) {
    try { $keep = Split-Path -Leaf (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json).bundle_dir } catch { return }
    if (-not $keep) { return }
  }
  Get-ChildItem -LiteralPath $base -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like 'bundle-*' -and $_.Name -ne $keep -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}

function Install-Cohere {
  $config = Join-Path $env:APPDATA 'com.karem.whatrust\cohere-asr.json'
  $existingHash = $null
  if (Test-Path -LiteralPath $config -PathType Leaf) {
    if ($ReplaceCohere) {
      $existingHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $config).Hash
      Write-Output 'Preparing a replacement Cohere configuration; the existing setup is kept until the new one succeeds.'
    } else {
      Write-Output 'Keeping the existing Cohere configuration.'
      return
    }
  }
  $manifest = Get-Content -LiteralPath (Join-Path $HelperDir 'cohere-packages.json') -Raw | ConvertFrom-Json
  $base = Join-Path $env:LOCALAPPDATA 'whatRust\cohere'
  New-Item -ItemType Directory -Force -Path $base | Out-Null
  # Shared with the app's setup, so neither removes the other's staging.
  $lock = [IO.File]::Open((Join-Path $base '.setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  try {
  Remove-UnusedCohereBundles $base $config
  $bundle = Join-Path $base ('bundle-' + [guid]::NewGuid().ToString('N'))
  $runtime = Join-Path $bundle 'python'
  $cache = Join-Path $bundle 'setup-downloads'
  New-Item -ItemType Directory -Force -Path $runtime, $cache | Out-Null
  try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $ProgressPreference = 'SilentlyContinue'
  $zip = Join-Path $cache $manifest.python.name
  Get-VerifiedInstaller $manifest.python.url $manifest.python.sha256 $zip
  [IO.Compression.ZipFile]::ExtractToDirectory($zip, $runtime)
  Remove-Item -LiteralPath $zip -Force
  $site = Join-Path $runtime 'Lib\site-packages'
  New-Item -ItemType Directory -Force -Path $site | Out-Null
  # Embedded Python's isolated path file makes the downloaded wheel directory
  # available even when the app launches the worker with -I.
  Add-Content -LiteralPath (Join-Path $runtime 'python312._pth') -Value 'Lib\site-packages' -Encoding ASCII
  foreach ($wheel in $manifest.wheels) {
    $archive = Join-Path $cache $wheel.name
    Get-VerifiedInstaller $wheel.url $wheel.sha256 $archive
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $site)
    Remove-Item -LiteralPath $archive -Force
  }
  $python = Join-Path $runtime 'python.exe'
  Write-Output 'Checking the Cohere runtime and downloading the model...'
  & $python -I (Join-Path $HelperDir 'cohere-setup.py') --root $bundle --helper-dir $HelperDir --model-preference $ModelPreference
  if ($LASTEXITCODE -ne 0) { throw 'Cohere download or inference test failed; see the installation details.' }
  $kind = (Get-Content -LiteralPath (Join-Path $bundle 'model-kind.txt') -Raw).Trim()
  if ($kind -notin @('full', 'nano')) { throw 'Cohere setup returned an invalid model selection.' }
  $gpuDevice = 0
  if ($kind -eq 'full') {
    if (-not [int]::TryParse((Get-Content -LiteralPath (Join-Path $bundle 'gpu-device.txt') -Raw).Trim(), [ref]$gpuDevice) -or $gpuDevice -lt 0 -or $gpuDevice -gt 7) { throw 'Cohere setup returned an invalid GPU selection.' }
  }
  New-Item -ItemType Directory -Force -Path (Split-Path $config) | Out-Null
  $cudaEnabled = Select-CudaRuntime $bundle $manifest $HelperDir $kind
  $json = @{ bundle_dir = $bundle; model = $kind; gpu_device_id = $gpuDevice; cuda = $cudaEnabled } | ConvertTo-Json -Compress
  # Stage beside the config, then atomically replace only the version we saw.
  Publish-CohereConfig $config $json $existingHash
  # Only now is the previous bundle no longer needed.
  Remove-UnusedCohereBundles $base $config
  Write-Output "Cohere $kind is configured."
  } catch {
    # Only discard the unique bundle created by this invocation, never a prior install.
    $resolved = [IO.Path]::GetFullPath($bundle)
    $parent = [IO.Path]::GetFullPath($base).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if ([IO.Path]::GetDirectoryName($resolved) -eq $parent -and [IO.Path]::GetFileName($resolved) -match '^bundle-[0-9a-f]{32}$') {
      Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
    }
    throw
  }
  } finally { $lock.Dispose() }
}

function Install-Transcription([string]$Architecture) {
  if ($Architecture -eq 'arm64') {
    $exe = Find-GenieX
    if (-not $exe) {
      if (Find-InstalledProgram 'GenieX CLI') { throw 'GenieX is registered but its executable was not found. Check its installation and retry in whatRust settings.' }
      $setup = Join-Path $env:TEMP 'whatrust-geniex-v0.12.0-setup.exe'
      Get-VerifiedInstaller 'https://github.com/qualcomm/GenieX/releases/download/v0.12.0/geniex-cli-setup-windows-arm64-v0.12.0.exe' '1d9de0144c42456cb89f7306e3f4885d5a5898def6c5dacd0f49cc91d07c10ce' $setup
      Write-Output 'Installing GenieX CLI...'
      $process = Start-Process -FilePath $setup -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-' -Wait -PassThru
      if ($process.ExitCode -ne 0) { throw "GenieX setup exited with code $($process.ExitCode)." }
      $exe = Find-GenieX
      if (-not $exe) { throw 'GenieX setup completed but its executable was not found.' }
    } else { Write-Output 'Using the existing GenieX CLI.' }
    if (Has-Q8Model $exe) { Write-Output 'Qwen3-ASR Q8 is already installed.' }
    else {
      Write-Output 'Downloading Qwen3-ASR Q8 (about 1.1 GiB); this may take several minutes...'
      Install-Q8Model $exe
    }
    Write-Output 'Testing local transcription on the NPU; model loading may take a few minutes...'
    if (-not (Test-GenieXNpu $exe)) {
      throw 'NPU_TEST_FAILED: GenieX could not run the audio test. Windows may have blocked a GenieX component, or the NPU or model may be unavailable. Open Windows Security with: Start-Process "windowsdefender://smartapp/". If Smart App Control blocked GenieX, install a fully signed GenieX release when available. Alternatively, you may turn Smart App Control off in Windows Security; this reduces protection for the entire PC. Re-enabling it may require a reset on some Windows versions. Then retry Test NPU in whatRust Settings > Transcription.'
    }
    Write-Output 'GenieX and the Q8 model responded on the NPU.'
  } else {
    Install-Cohere
  }
}

if ($MyInvocation.InvocationName -ne '.') {
  try {
    Install-Transcription $Architecture
    exit 0
  } catch {
    Write-Output "Transcription setup failed: $($_.Exception.Message)"
    if ($_.Exception.Message -like 'NPU_TEST_FAILED:*') { exit 2 }
    exit 1
  }
}
