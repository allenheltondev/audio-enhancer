$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Venv = Join-Path $Root '.venv-resemble-gate'
$Python = Join-Path $Venv 'Scripts/python.exe'
$Lock = Join-Path $Root 'tools/resemble_enhance_gate/requirements.lock'

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    throw 'uv is required to create the pinned gate environment.'
}

if (-not (Test-Path $Python)) {
    uv venv --python 3.11 $Venv
    if ($LASTEXITCODE -ne 0) { throw "uv venv failed with exit code $LASTEXITCODE" }
}
uv pip install --python $Python --index https://download.pytorch.org/whl/cu121 `
    'torch==2.1.1+cu121' 'torchaudio==2.1.1+cu121' 'torchvision==0.16.1+cu121'
if ($LASTEXITCODE -ne 0) { throw "PyTorch install failed with exit code $LASTEXITCODE" }
uv pip install --python $Python --requirements $Lock
if ($LASTEXITCODE -ne 0) { throw "Gate dependency install failed with exit code $LASTEXITCODE" }

Push-Location $Root
try {
    & $Python -m tools.resemble_enhance_gate.gate --prepare-only
    if ($LASTEXITCODE -ne 0) { throw "Gate artifact preparation failed with exit code $LASTEXITCODE" }
}
finally {
    Pop-Location
}
Write-Host "Prepared Resemble Enhance gate environment: $Venv"
