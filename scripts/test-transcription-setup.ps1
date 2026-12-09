# Exercises setup decisions without installing software or downloading a model.
$ErrorActionPreference = 'Stop'
$source = Join-Path (Split-Path -Parent $PSScriptRoot) 'src-tauri\windows\transcription-setup.ps1'
. $source

function Assert($value, $message) { if (-not $value) { throw $message }; Write-Output "ok: $message" }

# The real downloader must reject corrupt data before it can be executed.
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing); Set-Content -LiteralPath $OutFile -Value 'corrupt' }
$badFile = Join-Path $env:TEMP 'whatrust-transcription-hash-test.tmp'
$rejected = $false
try { Get-VerifiedInstaller 'https://invalid.example/test.exe' ('0' * 64) $badFile } catch { $rejected = $_.Exception.Message -like '*checksum*' }
Assert $rejected 'a corrupt download is rejected'

# Exercise the real JSON parsing with the schema emitted by GenieX 0.12.
function Test-GenieXList {
  $global:LASTEXITCODE = 0
  return $script:listJson
}
$script:listJson = '[]'
Assert (-not (Has-Q8Model Test-GenieXList)) 'an empty model list requires a download'
$script:listJson = '[{"name":"ggml-org/Qwen3-ASR-0.6B-GGUF","size":1183324768,"runtime":"llama_cpp","type":"vlm","precisions":["Q8_0"]}]'
Assert (Has-Q8Model Test-GenieXList) 'the GenieX JSON list recognizes the installed Q8 model'
$script:listJson = '[{"name":"ggml-org/Qwen3-ASR-0.6B-GGUF","precisions":["Q4_0"]},{"name":"another/model","precisions":["Q8_0"]}]'
Assert (-not (Has-Q8Model Test-GenieXList)) 'other models and precisions do not count as Q8'
$script:listJson = 'invalid json'
$rejected = $false
try { Has-Q8Model Test-GenieXList } catch { $rejected = $_.Exception.Message -like '*incompatible model list*' }
Assert $rejected 'invalid model JSON is reported'

$script:genieExists = $false
$script:modelExists = $false
$script:fluidExists = $false
$script:registered = $false
$script:downloads = @()
$script:starts = @()
$script:pulls = 0
$script:npuWorks = $true
$script:exitCode = 0
function Find-GenieX { if ($script:genieExists) { return 'mock-geniex.exe' }; return $null }
function Find-InstalledProgram($name) { return $script:registered }
function Get-VerifiedInstaller($url, $sha256, $destination) {
  $script:downloads += [pscustomobject]@{ Url = $url; Hash = $sha256 }
}
function Start-Process {
  param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
  $script:starts += [pscustomobject]@{ File = $FilePath; Args = @($ArgumentList) }
  if ($script:exitCode -eq 0) { $script:genieExists = $true; $script:fluidExists = $true }
  return [pscustomobject]@{ ExitCode = $script:exitCode }
}
function Has-Q8Model($exe) { return $script:modelExists }
function Install-Q8Model($exe) { $script:pulls++; $script:modelExists = $true }
function Test-GenieXNpu($exe) { return $script:npuWorks }
function Test-Path {
  param($LiteralPath, $PathType)
  if ($LiteralPath -like '*FluidVoice\fluidvoice.exe') { return $script:fluidExists }
  return Microsoft.PowerShell.Management\Test-Path -LiteralPath $LiteralPath -PathType $PathType
}

Install-Transcription arm64
Assert ($script:downloads.Count -eq 1 -and $script:downloads[0].Url -match 'qualcomm/GenieX/.+v0\.12\.0' -and $script:downloads[0].Hash -eq '1d9de0144c42456cb89f7306e3f4885d5a5898def6c5dacd0f49cc91d07c10ce') 'fresh ARM64 setup downloads the pinned GenieX installer'
Assert ($script:starts.Count -eq 1 -and $script:starts[0].Args -contains '/VERYSILENT' -and $script:pulls -eq 1) 'fresh ARM64 setup installs GenieX and downloads Q8'
Install-Transcription arm64
Assert ($script:downloads.Count -eq 1 -and $script:starts.Count -eq 1 -and $script:pulls -eq 1) 'existing GenieX and Q8 are not replaced or downloaded again'
$script:modelExists = $false
Install-Transcription arm64
Assert ($script:downloads.Count -eq 1 -and $script:starts.Count -eq 1 -and $script:pulls -eq 2) 'existing GenieX receives only the missing Q8 model'
$script:npuWorks = $false
$rejected = $false
try { Install-Transcription arm64 } catch { $rejected = $_.Exception.Message -like 'NPU_TEST_FAILED:*' -and $_.Exception.Message -like '*windowsdefender://smartapp/*' }
Assert $rejected 'a failed NPU test reports recovery guidance'
$script:npuWorks = $true

$script:genieExists = $false; $script:registered = $true
$rejected = $false
try { Install-Transcription arm64 } catch { $rejected = $_.Exception.Message -like '*registered*' }
Assert ($rejected -and $script:starts.Count -eq 1) 'a registered GenieX installation is not overwritten when its executable cannot be found'

$previousAppData = $env:APPDATA
$env:APPDATA = Join-Path $env:TEMP ('whatrust-existing-cohere-' + [guid]::NewGuid().ToString('N'))
$existingConfig = Join-Path $env:APPDATA 'com.karem.whatrust\cohere-asr.json'
New-Item -ItemType Directory -Force -Path (Split-Path $existingConfig) | Out-Null
[IO.File]::WriteAllText($existingConfig, '{"existing":true}')
Install-Cohere
Assert ([IO.File]::ReadAllText($existingConfig) -eq '{"existing":true}') 'existing Cohere configuration is preserved'
$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $existingConfig).Hash
Publish-CohereConfig $existingConfig '{"model":"nano"}' $hash
Assert ([IO.File]::ReadAllText($existingConfig) -eq '{"model":"nano"}') 'explicit replacement publishes a completed configuration'
$rejected = $false
try { Publish-CohereConfig $existingConfig '{"model":"full"}' $hash } catch { $rejected = $true }
Assert ($rejected -and [IO.File]::ReadAllText($existingConfig) -eq '{"model":"nano"}') 'a changed configuration is not overwritten'
$newConfig = Join-Path (Split-Path $existingConfig) 'new.json'
Publish-CohereConfig $newConfig '{"model":"nano"}' $null
$rejected = $false
try { Publish-CohereConfig $newConfig '{"model":"full"}' $null } catch { $rejected = $true }
Assert ($rejected -and [IO.File]::ReadAllText($newConfig) -eq '{"model":"nano"}') 'a concurrent new configuration is not overwritten'
$env:APPDATA = $previousAppData
$script:cudaCalls = 0
function Has-NvidiaGpu { return $script:hasNvidia }
function Install-CudaRuntime { $script:cudaCalls++; if ($script:cudaFails) { throw 'CUDA download or inference failed' } }
$script:hasNvidia = $false; $script:cudaFails = $false
Assert (-not (Select-CudaRuntime 'test' @{} 'test' 'nano') -and $script:cudaCalls -eq 0) 'no NVIDIA GPU skips CUDA installation'
$script:hasNvidia = $true; $script:cudaFails = $true
Assert (-not (Select-CudaRuntime 'test' @{} 'test' 'nano') -and $script:cudaCalls -eq 1) 'CUDA download or verification failure keeps the existing backend'
$script:cudaFails = $false
Assert ((Select-CudaRuntime 'test' @{} 'test' 'nano') -and $script:cudaCalls -eq 2) 'verified CUDA is selected'
$script:downloads = @(); $script:starts = @()
$script:cohereCalls = 0
function Install-Cohere { $script:cohereCalls++ }
Install-Transcription x64
Assert ($script:cohereCalls -eq 1 -and $script:downloads.Count -eq 0 -and $script:starts.Count -eq 0) 'x64 invokes Cohere setup rather than installing FluidVoice'
Write-Output 'Transcription setup tests passed.'
