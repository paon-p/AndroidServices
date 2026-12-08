[CmdletBinding()]
param(
    [string]$Python = 'python',
    [string]$ModelSource = 'https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/resolve/ac0f7aa46f57cd9b5ce5a5dc1290ea4effd4c2e0',
    [string]$ModelFile,
    [string]$RuntimeFile,
    [switch]$WithVulkan
)

$ErrorActionPreference = 'Stop'
$runtime = if ($env:WINDOWS_TRANSLATE_HOME) {
    [IO.Path]::GetFullPath($env:WINDOWS_TRANSLATE_HOME)
} else {
    [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../.local/windows-translate'))
}

function Invoke-Checked($Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable failed (exit $LASTEXITCODE)." }
}

function Confirm-Sha256($File, $Digest) {
    (Test-Path -LiteralPath $File -PathType Leaf) -and
        ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Digest)
}

function Get-Asset($Url, $File, $Digest, [switch]$Resume) {
    if (Confirm-Sha256 $File $Digest) { return }
    $partial = "$File.part"
    $curlArgs = @('--fail', '--location', '--connect-timeout', '20', '--speed-time', '45',
        '--speed-limit', '4096', '--retry', '2', '--output', $partial)
    if ($Resume) { $curlArgs += @('--continue-at', '-') }
    Invoke-Checked 'curl.exe' ($curlArgs + @($Url))
    if (-not (Confirm-Sha256 $partial $Digest)) {
        throw "SHA-256 mismatch: $partial. Remove the incomplete file before trying again."
    }
    Move-Item -LiteralPath $partial -Destination $File -Force
}

function Copy-Verified($Source, $File, $Digest) {
    if (Confirm-Sha256 $File $Digest) { return }
    if (-not (Confirm-Sha256 $Source $Digest)) { throw "SHA-256 mismatch: $Source" }
    Copy-Item -LiteralPath $Source -Destination "$File.part" -Force
    Move-Item -LiteralPath "$File.part" -Destination $File -Force
}

Invoke-Checked 'node' @('-e', "if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) < 24) process.exit(1)")
Invoke-Checked $Python @('-c', "import platform, sys; sys.exit(not (sys.platform == 'win32' and platform.machine().upper() in ('AMD64', 'X86_64') and sys.maxsize > 2**32 and sys.version_info[:2] in ((3, 12), (3, 13))))")
New-Item -ItemType Directory -Force -Path $runtime | Out-Null

$archive = Join-Path $runtime 'llama-b12859.zip'
$llama = Join-Path $runtime 'llama'
$runtimeTag = Join-Path $llama 'installed-b12859'
if (-not (Test-Path -LiteralPath $runtimeTag) -or -not (Test-Path -LiteralPath (Join-Path $llama 'llama-server.exe'))) {
    $archiveDigest = 'd62318c961794b46b690470490a856397d242f65d1a9122ace0a1dcbc82b8cc4'
    if ($RuntimeFile) {
        Copy-Verified $RuntimeFile $archive $archiveDigest
    } else {
        Get-Asset 'https://github.com/ggml-org/llama.cpp/releases/download/b12859/llama-b12859-bin-win-cpu-x64.zip?download=1' `
            $archive $archiveDigest -Resume
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $llama -Force
    New-Item -ItemType File -Force -Path $runtimeTag | Out-Null
}

if ($WithVulkan) {
    $vulkan = Join-Path $runtime 'llama-vulkan'
    $vulkanTag = Join-Path $vulkan 'installed-b12859'
    if (-not (Test-Path -LiteralPath $vulkanTag) -or
        -not (Test-Path -LiteralPath (Join-Path $vulkan 'llama-server.exe')) -or
        -not (Test-Path -LiteralPath (Join-Path $vulkan 'ggml-vulkan.dll'))) {
        $vulkanArchive = Join-Path $runtime 'llama-vulkan-b12859.zip'
        Get-Asset 'https://github.com/ggml-org/llama.cpp/releases/download/b12859/llama-b12859-bin-win-vulkan-x64.zip?download=1' `
            $vulkanArchive 'e62e0150c1ff7120edc891e47b496b1df34d10fc351d81b811ef7ef02c82d3a0' -Resume
        Expand-Archive -LiteralPath $vulkanArchive -DestinationPath $vulkan -Force
        New-Item -ItemType File -Force -Path $vulkanTag | Out-Null
    }
}

$venv = Join-Path $runtime 'venv'
$workerPython = Join-Path $venv 'Scripts/python.exe'
if (-not (Test-Path -LiteralPath $workerPython)) {
    Invoke-Checked $Python @('-m', 'venv', $venv)
}
Invoke-Checked $workerPython @('-m', 'pip', 'install', '--disable-pip-version-check',
    'rapidocr==3.10.0', 'onnxruntime==1.26.0', 'Pillow==12.2.0')
$models = Join-Path $venv 'Lib/site-packages/rapidocr/models'
if (-not (Confirm-Sha256 (Join-Path $models 'PP-OCRv6_det_small.onnx') '090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f') -or
    -not (Confirm-Sha256 (Join-Path $models 'PP-OCRv6_rec_small.onnx') '6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884')) {
    throw 'PP-OCRv6 small model verification failed.'
}
Get-Asset 'https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/dab3fe35379033fdcb2d0e9572fac0b36c9a9ebf/ppocr/utils/dict/ppocrv6_dict.txt' `
    (Join-Path $runtime 'ppocrv6_dict.txt') 'b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d'

$modelName = 'Hy-MT2-1.8B-Q4_K_M.gguf'
$model = Join-Path $runtime $modelName
$modelDigest = 'dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699'
if ($ModelFile) {
    Copy-Verified $ModelFile $model $modelDigest
} else {
    Get-Asset "$($ModelSource.TrimEnd('/'))/$modelName" $model $modelDigest -Resume
}

Write-Host 'Ready. Run: node windows-translate/translate.mjs web'
