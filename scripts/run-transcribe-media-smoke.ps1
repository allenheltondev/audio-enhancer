[CmdletBinding()]
param(
    [string]$Region = $(if ($env:AWS_REGION) { $env:AWS_REGION } elseif ($env:AWS_DEFAULT_REGION) { $env:AWS_DEFAULT_REGION } else { aws configure get region }),
    [string]$LanguageCode = "en-US",
    [ValidateRange(2, 30)][int]$MaxSpeakerLabels = 2,
    [string]$VocabularyName,
    [ValidateRange(30, 900)][int]$TimeoutSeconds = 300
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    $arguments = @(
        "-m", "tools.transcribe_media_smoke.smoke",
        "--region", $Region,
        "--language-code", $LanguageCode,
        "--max-speaker-labels", $MaxSpeakerLabels,
        "--timeout-seconds", $TimeoutSeconds
    )
    if ($VocabularyName) {
        $arguments += @("--vocabulary-name", $VocabularyName)
    }
    python @arguments
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
finally {
    Pop-Location
}
