[CmdletBinding()]
param(
    [string]$Region = 'us-east-1',
    [string]$Environment = 'sandbox',
    [string]$StackName = 'studio-enhancement-sandbox',
    [switch]$InvokeSmoke
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$implementationCommit = '8e978149bfe8abab3eb77d965d579a111afdb0ff'
function AwsJson([string[]]$Arguments) {
    $raw = & aws @Arguments --region $Region --output json
    if ($LASTEXITCODE -ne 0) { throw "AWS command failed: aws $($Arguments -join ' ')" }
    return $raw | ConvertFrom-Json
}
function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw "Verification failed: $Message" }
}
function SageMakerEndpointConfigJson([string]$Name) {
    # The installed AWS CLI service model predates S3FailurePath and drops that field from describe output.
    $raw = & python -c "import boto3,json,sys; print(json.dumps(boto3.client('sagemaker',region_name=sys.argv[2]).describe_endpoint_config(EndpointConfigName=sys.argv[1]),default=str))" $Name $Region
    if ($LASTEXITCODE -ne 0) { throw "Unable to describe SageMaker endpoint configuration: $Name" }
    return $raw | ConvertFrom-Json
}
function SageMakerInvokeAsyncJson([string]$EndpointName, [string]$InputLocation, [string]$InferenceId) {
    # The same CLI model predates FailureLocation, which is required for prompt failure detection.
    $raw = & python -c "import boto3,json,sys; print(json.dumps(boto3.client('sagemaker-runtime',region_name=sys.argv[4]).invoke_endpoint_async(EndpointName=sys.argv[1],InputLocation=sys.argv[2],ContentType='application/json',Accept='audio/wav',InferenceId=sys.argv[3]),default=str))" $EndpointName $InputLocation $InferenceId $Region
    if ($LASTEXITCODE -ne 0) { throw "Unable to invoke SageMaker endpoint asynchronously: $EndpointName" }
    return $raw | ConvertFrom-Json
}

$observedAt = [DateTime]::UtcNow
$account = (AwsJson @('sts', 'get-caller-identity')).Account
$stack = AwsJson @('cloudformation', 'describe-stacks', '--stack-name', $StackName)
Assert-True ($stack.Stacks[0].StackStatus -in @('CREATE_COMPLETE', 'UPDATE_COMPLETE')) 'endpoint stack is incomplete'
$outputs = @{}
foreach ($item in $stack.Stacks[0].Outputs) { $outputs[$item.OutputKey] = $item.OutputValue }
foreach ($name in @('EndpointName','EndpointLogGroupName','EndpointConfigName','ModelName','ImageUri','ModelDataUrl','ModelArtifactSha256','AsyncOutputPath','AsyncFailurePath','SuccessTopicArn','ErrorTopicArn','ScalableResourceId','GateProfile')) {
    Assert-True (-not [string]::IsNullOrWhiteSpace([string]$outputs[$name])) "missing output $name"
}
Assert-True ($outputs.ImageUri -match '@sha256:[0-9a-f]{64}$') 'image is not digest pinned'
Assert-True ($outputs.GateProfile -eq 'core=88200;context=220500;sampleRate=44100') 'deployed gate profile is unexpected'

$modelUri = [uri]$outputs.ModelDataUrl
$model = AwsJson @('sagemaker', 'describe-model', '--model-name', $outputs.ModelName)
Assert-True ($model.PrimaryContainer.Image -eq $outputs.ImageUri) 'model image does not match digest-pinned output'
Assert-True ($model.PrimaryContainer.ModelDataUrl -eq $outputs.ModelDataUrl) 'model artifact URL mismatch'
Assert-True ($model.PrimaryContainer.Environment.MODEL_ARTIFACT_SHA256 -eq $outputs.ModelArtifactSha256) 'model checksum environment mismatch'
Assert-True ($model.PrimaryContainer.Environment.STUDIO_MEDIA_BUCKET -eq $modelUri.Host) 'model media bucket environment mismatch'
$modelObject = AwsJson @('s3api', 'head-object', '--bucket', $modelUri.Host, '--key', $modelUri.AbsolutePath.TrimStart('/'))
Assert-True ($modelObject.Metadata.sha256 -eq $outputs.ModelArtifactSha256) 'model object checksum metadata mismatch'
Assert-True ($modelObject.Metadata.'implementation-commit' -eq $implementationCommit) 'model object implementation commit mismatch'

$config = SageMakerEndpointConfigJson $outputs.EndpointConfigName
Assert-True (@($config.ProductionVariants).Count -eq 1) 'endpoint must have exactly one production variant'
Assert-True ($config.ProductionVariants[0].InstanceType -eq 'ml.g6.xlarge') 'endpoint is not g6.xlarge'
Assert-True ($config.AsyncInferenceConfig.OutputConfig.S3OutputPath -eq $outputs.AsyncOutputPath) 'async output path mismatch'
Assert-True ($config.AsyncInferenceConfig.OutputConfig.S3FailurePath -eq $outputs.AsyncFailurePath) 'async failure path mismatch'
Assert-True ($config.AsyncInferenceConfig.OutputConfig.NotificationConfig.SuccessTopic -eq $outputs.SuccessTopicArn) 'success topic mismatch'
Assert-True ($config.AsyncInferenceConfig.OutputConfig.NotificationConfig.ErrorTopic -eq $outputs.ErrorTopicArn) 'error topic mismatch'
$endpoint = AwsJson @('sagemaker', 'describe-endpoint', '--endpoint-name', $outputs.EndpointName)
Assert-True ($endpoint.EndpointStatus -in @('InService', 'Updating')) "endpoint status is $($endpoint.EndpointStatus)"
if ($endpoint.EndpointStatus -eq 'Updating') {
    $variantMessages = @($endpoint.ProductionVariants | ForEach-Object { $_.VariantStatus } | ForEach-Object { $_.StatusMessage }) -join '; '
    Assert-True ($variantMessages -match 'Scaling (out|in)') "endpoint update is not an autoscaling transition: $variantMessages"
}
Assert-True ($endpoint.EndpointConfigName -eq $outputs.EndpointConfigName) 'endpoint is not using the published endpoint configuration'
$expectedLogGroupName = "/aws/sagemaker/Endpoints/$($outputs.EndpointName)"
Assert-True ($outputs.EndpointLogGroupName -eq $expectedLogGroupName) 'endpoint log group output does not match the SageMaker endpoint name'
$logGroups = AwsJson @('logs', 'describe-log-groups', '--log-group-name-prefix', $outputs.EndpointLogGroupName)
$endpointLogGroups = @($logGroups.logGroups | Where-Object logGroupName -eq $outputs.EndpointLogGroupName)
Assert-True ($endpointLogGroups.Count -eq 1) 'retained endpoint log group is absent or ambiguous'
Assert-True ($null -ne $endpointLogGroups[0].retentionInDays -and $endpointLogGroups[0].retentionInDays -gt 0) 'endpoint log retention is not configured'
$target = AwsJson @('application-autoscaling', 'describe-scalable-targets', '--service-namespace', 'sagemaker', '--resource-ids', $outputs.ScalableResourceId)
Assert-True (@($target.ScalableTargets).Count -eq 1) 'autoscaling target is absent'
Assert-True ($target.ScalableTargets[0].MinCapacity -eq 0 -and $target.ScalableTargets[0].MaxCapacity -eq 1) 'autoscaling is not Min=0/Max=1'
$policies = AwsJson @('application-autoscaling', 'describe-scaling-policies', '--service-namespace', 'sagemaker', '--resource-id', $outputs.ScalableResourceId)
Assert-True (@($policies.ScalingPolicies | Where-Object PolicyType -eq 'TargetTrackingScaling').Count -eq 1) 'backlog target tracking is absent'
Assert-True (@($policies.ScalingPolicies | Where-Object PolicyType -eq 'StepScaling').Count -eq 1) 'scale-from-zero step policy is absent'

$smoke = $null
if ($InvokeSmoke) {
    $bucket = $modelUri.Host
    $inputPath = Join-Path $repoRoot 'tools\resemble_enhance_gate\work\requests\male-speech-context-220500-chunk-0-input.wav'
    Assert-True (Test-Path $inputPath) 'passing-gate smoke WAV is absent'
    $inputSha = (Get-FileHash $inputPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $inputKey = "enhanced/sagemaker-async/smoke/input-$inputSha.wav"
    $manifestKey = "enhanced/sagemaker-async/smoke/request-$inputSha.json"
    & aws s3api put-object --bucket $bucket --key $inputKey --body $inputPath --region $Region | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'smoke input upload failed' }
    $manifest = [ordered]@{
        schemaVersion='studio-enhancement-chunk-request-v1'; requestId="task-1.4-smoke:$inputSha"
        input=[ordered]@{s3Uri="s3://$bucket/$inputKey";sha256=$inputSha;sampleCount=308700;sampleRate=44100;channels=1;bitDepth=24}
        requestRange=[ordered]@{startSample=0;endSample=308700}
        coreRange=[ordered]@{startSample=0;endSample=88200}
        context=[ordered]@{leftSamples=0;rightSamples=220500}
        processingProfile=[ordered]@{version='resemble-gate-v2-5s-context';coreSamples=88200;contextSamples=220500}
    }
    $tempManifest = Join-Path ([IO.Path]::GetTempPath()) "studio-enhancement-$([guid]::NewGuid()).json"
    $tempOutput = "$tempManifest.wav"
    $tempFailure = "$tempManifest.error.txt"
    try {
        $manifestJson = $manifest | ConvertTo-Json -Depth 5 -Compress
        [IO.File]::WriteAllText($tempManifest, $manifestJson, [Text.UTF8Encoding]::new($false))
        $manifestSha = (Get-FileHash $tempManifest -Algorithm SHA256).Hash.ToLowerInvariant()
        & aws s3api put-object --bucket $bucket --key $manifestKey --body $tempManifest --content-type application/json --region $Region | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'smoke manifest upload failed' }
        $submittedAt = [DateTime]::UtcNow
        $inferenceId = "task-1-4-$($inputSha.Substring(0,16))"
        $invocation = SageMakerInvokeAsyncJson $outputs.EndpointName "s3://$bucket/$manifestKey" $inferenceId
        $deadline = $submittedAt.AddMinutes(20)
        $outputUri = [uri]$invocation.OutputLocation
        $failureUri = if ($invocation.FailureLocation) { [uri]$invocation.FailureLocation } else { $null }
        do {
            Start-Sleep -Seconds 20
            $previousPreference = $ErrorActionPreference
            $ErrorActionPreference = 'SilentlyContinue'
            & aws s3api head-object --bucket $outputUri.Host --key $outputUri.AbsolutePath.TrimStart('/') --region $Region 2>$null | Out-Null
            $ready = $LASTEXITCODE -eq 0
            $failed = $false
            if (-not $ready -and $failureUri) {
                & aws s3api head-object --bucket $failureUri.Host --key $failureUri.AbsolutePath.TrimStart('/') --region $Region 2>$null | Out-Null
                $failed = $LASTEXITCODE -eq 0
            }
            $ErrorActionPreference = $previousPreference
            if (-not $ready -and -not $failed) {
                $current = AwsJson @('sagemaker','describe-endpoint','--endpoint-name',$outputs.EndpointName)
                Assert-True ($current.EndpointStatus -in @('InService', 'Updating')) 'endpoint entered a terminal state while smoke was queued'
            }
        } until ($ready -or $failed -or [DateTime]::UtcNow -ge $deadline)
        if ($failed) {
            & aws s3api get-object --bucket $failureUri.Host --key $failureUri.AbsolutePath.TrimStart('/') $tempFailure --region $Region | Out-Null
            $failureMessage = if (Test-Path $tempFailure) { Get-Content $tempFailure -Raw } else { 'unknown asynchronous inference failure' }
            throw "async smoke failed: $failureMessage"
        }
        Assert-True $ready 'async smoke output did not arrive within 20 minutes'
        $completedAt = [DateTime]::UtcNow
        & aws s3api get-object --bucket $outputUri.Host --key $outputUri.AbsolutePath.TrimStart('/') $tempOutput --region $Region | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'smoke output download failed' }
        $inspection = & python -c "import json,soundfile as sf,numpy as np,sys; x,r=sf.read(sys.argv[1],always_2d=True); print(json.dumps({'samples':len(x),'rate':r,'channels':x.shape[1],'finite':bool(np.isfinite(x).all()),'subtype':sf.info(sys.argv[1]).subtype}))" $tempOutput | ConvertFrom-Json
        Assert-True ($LASTEXITCODE -eq 0) 'smoke output inspection failed'
        Assert-True ($inspection.samples -eq 308700 -and $inspection.rate -eq 44100 -and $inspection.channels -eq 1 -and $inspection.finite -and $inspection.subtype -eq 'PCM_24') 'smoke output violated exact media contract'
        $smoke = [ordered]@{
            result = 'PASS'
            inferenceId = $invocation.InferenceId
            submittedAt = $submittedAt.ToString('o')
            completedAt = $completedAt.ToString('o')
            elapsedSeconds = [Math]::Round(($completedAt - $submittedAt).TotalSeconds, 3)
            inputLocation = "s3://$bucket/$manifestKey"
            outputLocation = $invocation.OutputLocation
            inputSha256 = $inputSha
            manifestSha256 = $manifestSha
            outputSha256 = (Get-FileHash $tempOutput -Algorithm SHA256).Hash.ToLowerInvariant()
            media = [ordered]@{ sampleCount=$inspection.samples; sampleRate=$inspection.rate; channels=$inspection.channels; finite=$inspection.finite; subtype=$inspection.subtype }
        }
    } finally {
        Remove-Item $tempManifest,$tempOutput,$tempFailure -Force -ErrorAction SilentlyContinue
    }
}

$result = [ordered]@{
    schemaVersion = 'studio-resemble-enhance-endpoint-evidence-v1'
    result = $(if ($InvokeSmoke) { 'PASS' } else { 'CONFIG_PASS' })
    observedAt = $observedAt.ToString('o')
    accountId = $account
    region = $Region
    environment = $Environment
    stack = [ordered]@{ name=$StackName; status=$stack.Stacks[0].StackStatus }
    endpoint = [ordered]@{
        name=$outputs.EndpointName; status=$endpoint.EndpointStatus; configName=$outputs.EndpointConfigName
        logGroupName=$outputs.EndpointLogGroupName; logRetentionDays=$endpointLogGroups[0].retentionInDays
        instanceType=$config.ProductionVariants[0].InstanceType; minCapacity=$target.ScalableTargets[0].MinCapacity; maxCapacity=$target.ScalableTargets[0].MaxCapacity
        scalableResourceId=$outputs.ScalableResourceId; scalingPolicyTypes=@($policies.ScalingPolicies | Sort-Object PolicyType | ForEach-Object PolicyType)
    }
    model = [ordered]@{
        name=$outputs.ModelName; artifactUrl=$outputs.ModelDataUrl; artifactSha256=$outputs.ModelArtifactSha256
        implementationCommit=$implementationCommit; imageUri=$outputs.ImageUri; gateProfile=$outputs.GateProfile
    }
    async = [ordered]@{
        outputPath=$outputs.AsyncOutputPath; failurePath=$outputs.AsyncFailurePath
        successTopicArn=$outputs.SuccessTopicArn; errorTopicArn=$outputs.ErrorTopicArn
    }
    smoke = $smoke
}
$json = $result | ConvertTo-Json -Depth 8
if ($InvokeSmoke) {
    $evidenceDir = Join-Path $repoRoot 'evidence\resemble-enhance-endpoint'
    New-Item $evidenceDir -ItemType Directory -Force | Out-Null
    $timestamp = $observedAt.ToString('yyyyMMddTHHmmssZ')
    [IO.File]::WriteAllText((Join-Path $evidenceDir "$timestamp.json"), $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $evidenceDir 'latest.json'), $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
}
$json
