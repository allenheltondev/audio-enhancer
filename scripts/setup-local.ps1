# One-time setup for trying the enhancer on your own machine (NVIDIA GPU recommended).
# Needs uv (https://docs.astral.sh/uv/) and ffmpeg on PATH (winget install ffmpeg).
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Venv = Join-Path $Root '.venv'

foreach ($tool in 'uv', 'ffmpeg') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is required and was not found on PATH." }
}
uv venv --python 3.11 $Venv
if ($LASTEXITCODE -ne 0) { throw 'uv venv failed.' }
uv pip install --python $Venv --index https://download.pytorch.org/whl/cu121 `
    'torch==2.1.1+cu121' 'torchaudio==2.1.1+cu121' 'torchvision==0.16.1+cu121'
if ($LASTEXITCODE -ne 0) { throw 'PyTorch install failed.' }
uv pip install --python $Venv --requirements (Join-Path $Root 'enhancement/requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'Dependency install failed.' }
Write-Host 'Ready. Try: ./scripts/enhance-local.ps1 path\to\recordings path\to\output'
