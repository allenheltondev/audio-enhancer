[CmdletBinding()]
param(
    [string]$ConfigEnv = 'sandbox'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot
try {
    sam validate --lint --template-file template.yaml
    if ($LASTEXITCODE -ne 0) { throw 'SAM template validation failed.' }

    sam build --config-env $ConfigEnv
    if ($LASTEXITCODE -ne 0) { throw 'SAM build failed.' }

    # SharedCoreContract is a deployment-time custom resource. It intentionally
    # fails before Studio media/runtime resources when the upstream contract is
    # missing, stale, cross-account, cross-Region, or points to mismatched resources.
    sam deploy --config-env $ConfigEnv
    if ($LASTEXITCODE -ne 0) { throw 'SAM deployment failed; inspect SharedCoreContract stack events.' }
}
finally {
    Pop-Location
}
