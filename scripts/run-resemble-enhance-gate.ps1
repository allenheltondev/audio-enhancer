$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$Python = Join-Path $Root '.venv-resemble-gate/Scripts/python.exe'
if (-not (Test-Path $Python)) {
    Write-Error 'Run scripts/setup-resemble-enhance-gate.ps1 first.'
    exit 2
}
Push-Location $Root
try {
    & $Python -m tools.resemble_enhance_gate.gate @args
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
