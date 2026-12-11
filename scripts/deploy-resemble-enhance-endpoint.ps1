[CmdletBinding()]
param(
    [string]$Region = 'us-east-1',
    [string]$Environment = 'sandbox',
    [string]$Owner = 'allen',
    [string]$BootstrapStackName = 'studio-bootstrap-sandbox',
    [string]$EndpointStackName = 'studio-enhancement-sandbox'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$implementationCommit = '8e978149bfe8abab3eb77d965d579a111afdb0ff'
$account = (& aws sts get-caller-identity --region $Region --query Account --output text).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve AWS account.' }
$repository = "studio-$Environment-resemble-enhance"
$registry = "$account.dkr.ecr.$Region.amazonaws.com"
$cache = Join-Path $repoRoot '.cache\enhancement-endpoint-build'
$modelDir = Join-Path $repoRoot '.cache\resemble-enhance-gate\model\enhancer_stage2'
$sourceDir = Join-Path $repoRoot '.cache\resemble-enhance-gate\source'
$contextDir = Join-Path $cache 'context'
$modelArchive = Join-Path $cache 'model.tar.gz'

function Invoke-Aws([string[]]$Arguments) {
    & aws @Arguments --region $Region
    if ($LASTEXITCODE -ne 0) { throw "AWS command failed: aws $($Arguments -join ' ')" }
}
function Stack-Outputs([string]$Name) {
    $json = & aws cloudformation describe-stacks --stack-name $Name --region $Region --output json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw "Stack not found: $Name" }
    $values = @{}
    foreach ($item in $json.Stacks[0].Outputs) { $values[$item.OutputKey] = $item.OutputValue }
    return $values
}
function Get-StringSha256([string]$Value) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
        return ([BitConverter]::ToString($algorithm.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    } finally {
        $algorithm.Dispose()
    }
}
function Get-CanonicalTreeSha256([string]$Root, [string]$BaseImage) {
    $rootPath = (Resolve-Path $Root).Path.TrimEnd('\', '/')
    $entries = foreach ($file in Get-ChildItem $rootPath -Recurse -File | Sort-Object FullName) {
        $relative = $file.FullName.Substring($rootPath.Length).TrimStart('\', '/').Replace('\', '/')
        $hash = (Get-FileHash $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        "$relative`t$($file.Length)`t$hash"
    }
    return Get-StringSha256 (($entries -join "`n") + "`nbaseImage`t$BaseImage`n")
}

Push-Location $repoRoot
try {
    $gate = Get-Content 'evidence\resemble-enhance-gate\latest.json' -Raw | ConvertFrom-Json
    if ($gate.status -ne 'PASS' -or -not $gate.dependent_enhancement_tasks_may_proceed) {
        throw 'The local Resemble Enhance gate is not a passing prerequisite.'
    }
    if ($gate.artifacts.implementation_commit -ne $implementationCommit) {
        throw "The gate implementation commit is not the packaged commit: $($gate.artifacts.implementation_commit)"
    }
    if ($gate.config.audio.selected_context_samples -ne 220500 -or $gate.config.audio.core_samples -ne 88200) {
        throw 'The gate profile is not the tested 2-second core / 5-second context profile.'
    }
    $bootstrap = Stack-Outputs $BootstrapStackName
    foreach ($name in @('MediaBucketName', 'KmsKeyArn', 'EnhancementEndpointRoleArn')) {
        if (-not $bootstrap[$name]) { throw "Bootstrap output is missing: $name" }
    }
    if (-not (Test-Path $modelDir) -or -not (Test-Path $sourceDir)) { throw 'Pinned gate source/model cache is missing.' }

    Remove-Item $cache -Recurse -Force -ErrorAction SilentlyContinue
    New-Item $contextDir -ItemType Directory -Force | Out-Null
    Copy-Item 'enhancement_endpoint\*' $contextDir -Recurse
    Copy-Item $sourceDir (Join-Path $contextDir 'upstream') -Recurse
    Copy-Item 'tools\resemble_enhance_gate\compat' (Join-Path $contextDir 'compat') -Recurse

    foreach ($file in $gate.config.model.files) {
        $path = Join-Path $modelDir ($file.path -replace '/', '\')
        $actual = (Get-FileHash $path -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $file.sha256) { throw "Model member checksum mismatch: $($file.path)" }
    }
    tar -czf $modelArchive -C $modelDir .
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create model artifact.' }
    $modelSha = (Get-FileHash $modelArchive -Algorithm SHA256).Hash.ToLowerInvariant()
    $modelKey = "enhanced/model-artifacts/resemble-enhance/$($implementationCommit.Substring(0,8))/$modelSha/model.tar.gz"
    $modelUrl = "s3://$($bootstrap.MediaBucketName)/$modelKey"

    $previousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'SilentlyContinue'
    $repositoryDescription = & aws ecr describe-repositories --repository-names $repository --region $Region --output json 2>$null | ConvertFrom-Json
    $repositoryExists = $LASTEXITCODE -eq 0
    $ErrorActionPreference = $previousPreference
    if (-not $repositoryExists) {
        Invoke-Aws @('ecr','create-repository','--repository-name',$repository,'--image-scanning-configuration','scanOnPush=false','--image-tag-mutability','IMMUTABLE')
    } elseif ($repositoryDescription.repositories[0].imageTagMutability -ne 'IMMUTABLE') {
        throw "ECR repository $repository must use immutable tags."
    }

    $baseTag = 'pytorch/pytorch:2.1.1-cuda12.1-cudnn8-runtime'
    docker pull $baseTag
    if ($LASTEXITCODE -ne 0) { throw 'Failed to pull pinned PyTorch base.' }
    $basePinned = (docker image inspect $baseTag --format '{{index .RepoDigests 0}}').Trim()
    if ($basePinned -notmatch '@sha256:[0-9a-f]{64}$') { throw 'Base image did not resolve to a digest.' }

    $buildContextSha = Get-CanonicalTreeSha256 $contextDir $basePinned
    $buildId = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
    $imageTag = "resemble-$($implementationCommit.Substring(0,8))-$($buildContextSha.Substring(0,20))-$buildId"
    $image = "$registry/$repository`:$imageTag"
    docker build --pull=false --build-arg "BASE_IMAGE=$basePinned" `
      --label "studio.resemble.commit=$implementationCommit" `
      --label "studio.build-context.sha256=$buildContextSha" `
      --label 'studio.gate.profile=core-88200-context-220500' -t $image $contextDir
    if ($LASTEXITCODE -ne 0) { throw 'Enhancement image build failed.' }

    $containerSmokeInput = Join-Path $repoRoot 'tools\resemble_enhance_gate\work\requests\male-speech-context-220500-chunk-0-input.wav'
    if (-not (Test-Path $containerSmokeInput)) { throw 'Passing-gate container smoke input is missing.' }
    docker run --rm --gpus all --entrypoint python `
      -e STUDIO_MEDIA_BUCKET=container-smoke -e "MODEL_ARTIFACT_SHA256=$modelSha" `
      -v "${modelDir}:/opt/ml/model:ro" -v "${containerSmokeInput}:/tmp/input.wav:ro" $image `
      -c "import io,soundfile as sf,serve; x,r=sf.read('/tmp/input.wav',dtype='float32'); assert r==44100 and x.ndim==1; encoded=serve.run_enhancement(x,len(x)); y=sf.SoundFile(io.BytesIO(encoded)); assert y.samplerate==44100 and y.channels==1 and len(y)==len(x) and y.subtype=='PCM_24'; print('container inference smoke PASS')"
    if ($LASTEXITCODE -ne 0) { throw 'Enhancement image inference smoke failed.' }

    & aws ecr get-login-password --region $Region | docker login --username AWS --password-stdin $registry
    if ($LASTEXITCODE -ne 0) { throw 'ECR login failed.' }
    docker push $image
    if ($LASTEXITCODE -ne 0) { throw 'ECR image push failed.' }
    $imageDigest = (& aws ecr describe-images --repository-name $repository --image-ids "imageTag=$imageTag" --region $Region --query 'imageDetails[0].imageDigest' --output text).Trim()
    if ($imageDigest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'ECR did not return an image digest.' }
    $imageUri = "$registry/$repository@$imageDigest"
    $artifactId = (Get-StringSha256 "$modelSha`n$imageDigest`n").Substring(0, 12)

    Invoke-Aws @('s3api','put-object','--bucket',$bootstrap.MediaBucketName,'--key',$modelKey,'--body',$modelArchive,
                 '--server-side-encryption','aws:kms','--ssekms-key-id',$bootstrap.KmsKeyArn,
                 '--metadata',"sha256=$modelSha,implementation-commit=$implementationCommit,profile=gate-v2-5s-context")

    $stackStatus = (& aws cloudformation describe-stacks --stack-name $EndpointStackName --region $Region --query 'Stacks[0].StackStatus' --output text 2>$null)
    if ($LASTEXITCODE -eq 0 -and $stackStatus.Trim() -eq 'ROLLBACK_COMPLETE') {
        Invoke-Aws @('cloudformation','delete-stack','--stack-name',$EndpointStackName)
        Invoke-Aws @('cloudformation','wait','stack-delete-complete','--stack-name',$EndpointStackName)
    }
    $endpointRoleName = ($bootstrap.EnhancementEndpointRoleArn -split '/')[-1]
    & aws cloudformation deploy --template-file 'infra\enhancement-endpoint.yaml' --stack-name $EndpointStackName --region $Region `
      --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --tags Application=studio Environment=$Environment Owner=$Owner `
      --parameter-overrides "Environment=$Environment" "Owner=$Owner" "MediaBucketName=$($bootstrap.MediaBucketName)" `
      "EndpointRoleArn=$($bootstrap.EnhancementEndpointRoleArn)" "EndpointRoleName=$endpointRoleName" `
      "ArtifactId=$artifactId" "ImageUri=$imageUri" "ModelDataUrl=$modelUrl" "ModelArtifactSha256=$modelSha"
    if ($LASTEXITCODE -ne 0) { throw 'Endpoint CloudFormation deployment failed.' }

    [ordered]@{
        ImageUri = $imageUri
        ImageTag = $imageTag
        BaseImage = $basePinned
        BuildContextSha256 = $buildContextSha
        ImplementationCommit = $implementationCommit
        ModelDataUrl = $modelUrl
        ModelArtifactSha256 = $modelSha
        ArtifactId = $artifactId
        EndpointStack = $EndpointStackName
    } | ConvertTo-Json
}
finally {
    Pop-Location
}
