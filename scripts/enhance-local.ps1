# Enhance a file or a folder of recordings locally. The first run downloads the model (about 700 MB).
#   ./scripts/enhance-local.ps1 recordings enhanced
#   ./scripts/enhance-local.ps1 noisy.m4a clean.wav --nfe 32
$Root = Split-Path -Parent $PSScriptRoot
$Python = Join-Path $Root '.venv/Scripts/python.exe'
if (-not (Test-Path $Python)) { Write-Error 'Run scripts/setup-local.ps1 first.'; exit 2 }
& $Python (Join-Path $Root 'enhancement/cli.py') @args
exit $LASTEXITCODE
