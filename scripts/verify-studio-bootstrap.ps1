[CmdletBinding()]
param(
    [string]$StackName = 'studio-bootstrap-sandbox',
    [string]$Region = 'us-east-1',
    [string]$ExpectedOrigin = 'http://localhost:5173',
    [int]$ExpectedRetentionDays = 14
)

$ErrorActionPreference = 'Stop'
function AwsJson([string[]]$Arguments) {
    $raw = & aws @Arguments --region $Region --output json
    if ($LASTEXITCODE -ne 0) { throw "AWS command failed: aws $($Arguments -join ' ')" }
    return $raw | ConvertFrom-Json
}
function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw "Verification failed: $Message" }
}

$stack = AwsJson @('cloudformation', 'describe-stacks', '--stack-name', $StackName)
Assert-True ($stack.Stacks[0].StackStatus -in @('CREATE_COMPLETE', 'UPDATE_COMPLETE')) 'stack is not complete'
$outputs = @{}
foreach ($output in $stack.Stacks[0].Outputs) { $outputs[$output.OutputKey] = $output.OutputValue }
$requiredOutputs = @(
    'BootstrapContractVersion', 'SharedCoreContractVersion', 'CoreStackName',
    'ProjectTableName', 'ProjectTableArn', 'ProjectTableStreamArn', 'EventBusName', 'EventBusArn',
    'KmsKeyArn', 'UserPoolId', 'UserPoolClientId', 'MediaBucketName', 'MediaBucketArn',
    'RawKeyNamespace', 'EnhancedKeyNamespace', 'PreviewsKeyNamespace', 'RendersKeyNamespace',
    'ProjectStoreRoleArn', 'ApiRoleArn', 'MediaWorkerRoleArn', 'ProviderSubmitterRoleArn',
    'CallbackRoleArn', 'EnhancementEndpointRoleArn', 'ProjectStoreLogGroupName', 'ApiLogGroupName',
    'MediaWorkerLogGroupName', 'ProviderSubmitterLogGroupName', 'CallbackLogGroupName',
    'EnhancementEndpointLogGroupName'
)
foreach ($name in $requiredOutputs) { Assert-True ($outputs.ContainsKey($name) -and $outputs[$name]) "missing output $name" }
Assert-True ($outputs.BootstrapContractVersion -eq 'studio-bootstrap-v1') 'bootstrap contract version mismatch'
Assert-True ($outputs.SharedCoreContractVersion -eq 'studio-shared-v1') 'shared contract version mismatch'

$table = AwsJson @('dynamodb', 'describe-table', '--table-name', $outputs.ProjectTableName)
Assert-True ($table.Table.TableArn -eq $outputs.ProjectTableArn) 'table ARN wiring mismatch'
Assert-True ($table.Table.LatestStreamArn -eq $outputs.ProjectTableStreamArn) 'table stream wiring mismatch'
$bus = AwsJson @('events', 'describe-event-bus', '--name', $outputs.EventBusName)
Assert-True ($bus.Arn -eq $outputs.EventBusArn) 'event bus wiring mismatch'
$key = AwsJson @('kms', 'describe-key', '--key-id', $outputs.KmsKeyArn)
Assert-True ($key.KeyMetadata.KeyState -eq 'Enabled' -and $key.KeyMetadata.KeyManager -eq 'CUSTOMER') 'KMS key is not enabled/customer-managed'
$pool = AwsJson @('cognito-idp', 'describe-user-pool', '--user-pool-id', $outputs.UserPoolId)
Assert-True ($pool.UserPool.Id -eq $outputs.UserPoolId) 'user pool wiring mismatch'
$client = AwsJson @('cognito-idp', 'describe-user-pool-client', '--user-pool-id', $outputs.UserPoolId, '--client-id', $outputs.UserPoolClientId)
Assert-True ($client.UserPoolClient.ClientId -eq $outputs.UserPoolClientId) 'user pool client wiring mismatch'

$bucket = $outputs.MediaBucketName
$encryption = AwsJson @('s3api', 'get-bucket-encryption', '--bucket', $bucket)
$defaultEncryption = $encryption.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault
Assert-True ($defaultEncryption.SSEAlgorithm -eq 'aws:kms') 'bucket default encryption is not SSE-KMS'
Assert-True ($defaultEncryption.KMSMasterKeyID -eq $outputs.KmsKeyArn) 'bucket KMS key wiring mismatch'
$versioning = AwsJson @('s3api', 'get-bucket-versioning', '--bucket', $bucket)
Assert-True ($versioning.Status -eq 'Enabled') 'bucket versioning is disabled'
$ownership = AwsJson @('s3api', 'get-bucket-ownership-controls', '--bucket', $bucket)
Assert-True ($ownership.OwnershipControls.Rules[0].ObjectOwnership -eq 'BucketOwnerEnforced') 'bucket owner enforcement missing'
$public = AwsJson @('s3api', 'get-public-access-block', '--bucket', $bucket)
foreach ($field in @('BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets')) {
    Assert-True ($public.PublicAccessBlockConfiguration.$field -eq $true) "public access control $field is disabled"
}
$policy = AwsJson @('s3api', 'get-bucket-policy', '--bucket', $bucket)
$policyDocument = $policy.Policy | ConvertFrom-Json
$tlsDeny = $policyDocument.Statement | Where-Object { $_.Effect -eq 'Deny' -and $_.Condition.Bool.'aws:SecureTransport' -eq 'false' }
Assert-True ($null -ne $tlsDeny) 'TLS-only bucket policy is absent'

$cors = AwsJson @('s3api', 'get-bucket-cors', '--bucket', $bucket)
$rule = $cors.CORSRules | Where-Object { $_.AllowedOrigins -contains $ExpectedOrigin }
Assert-True ($null -ne $rule) 'configured CORS origin is absent'
foreach ($method in @('GET', 'HEAD', 'PUT', 'POST')) { Assert-True ($rule.AllowedMethods -contains $method) "CORS method $method is absent" }
foreach ($header in @('Accept-Ranges', 'Content-Length', 'Content-Range', 'ETag')) { Assert-True ($rule.ExposeHeaders -contains $header) "CORS exposed header $header is absent" }

$expectedNamespaces = @{
    RawKeyNamespace = 'raw/owners/{sub}/projects/{projectId}/tracks/{trackId}/assets/{assetId}/'
    EnhancedKeyNamespace = 'enhanced/owners/{sub}/projects/{projectId}/tracks/{trackId}/assets/{assetId}/'
    PreviewsKeyNamespace = 'previews/owners/{sub}/projects/{projectId}/tracks/{trackId}/assets/{assetId}/'
    RendersKeyNamespace = 'renders/owners/{sub}/projects/{projectId}/tracks/{trackId}/exports/{exportId}/'
}
foreach ($entry in $expectedNamespaces.GetEnumerator()) { Assert-True ($outputs[$entry.Key] -eq $entry.Value) "namespace output $($entry.Key) mismatch" }

$roleTrust = @{
    ProjectStoreRoleArn = 'lambda.amazonaws.com'; ApiRoleArn = 'lambda.amazonaws.com'
    MediaWorkerRoleArn = 'lambda.amazonaws.com'; ProviderSubmitterRoleArn = 'lambda.amazonaws.com'
    CallbackRoleArn = 'lambda.amazonaws.com'; EnhancementEndpointRoleArn = 'sagemaker.amazonaws.com'
}
foreach ($entry in $roleTrust.GetEnumerator()) {
    $roleName = ($outputs[$entry.Key] -split '/')[-1]
    $role = AwsJson @('iam', 'get-role', '--role-name', $roleName)
    $services = @($role.Role.AssumeRolePolicyDocument.Statement.Principal.Service)
    Assert-True ($services -contains $entry.Value) "role $roleName cannot be assumed by $($entry.Value)"
}

foreach ($name in $requiredOutputs | Where-Object { $_ -like '*LogGroupName' }) {
    $groups = AwsJson @('logs', 'describe-log-groups', '--log-group-name-prefix', $outputs[$name])
    $match = $groups.logGroups | Where-Object { $_.logGroupName -eq $outputs[$name] }
    Assert-True ($null -ne $match) "log group $($outputs[$name]) is absent"
    Assert-True ($match.retentionInDays -eq $ExpectedRetentionDays) "log group $($outputs[$name]) retention mismatch"
}

$tempInput = Join-Path ([IO.Path]::GetTempPath()) "studio-range-$([guid]::NewGuid()).txt"
$tempOutput = "$tempInput.out"
$testKey = 'previews/owners/bootstrap-verifier/projects/bootstrap/tracks/bootstrap/assets/bootstrap/range.txt'
$versionId = $null
try {
    [IO.File]::WriteAllText($tempInput, '0123456789', [Text.UTF8Encoding]::new($false))
    $put = AwsJson @('s3api', 'put-object', '--bucket', $bucket, '--key', $testKey, '--body', $tempInput, '--content-type', 'text/plain')
    $versionId = $put.VersionId
    $head = AwsJson @('s3api', 'head-object', '--bucket', $bucket, '--key', $testKey)
    Assert-True ($head.ServerSideEncryption -eq 'aws:kms') 'uploaded object did not inherit SSE-KMS'
    $range = & aws s3api get-object --bucket $bucket --key $testKey --range 'bytes=2-5' $tempOutput --region $Region --output json | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw 'S3 byte-range GET failed' }
    Assert-True ($range.AcceptRanges -eq 'bytes' -and $range.ContentLength -eq 4) 'S3 range response contract mismatch'
    Assert-True ([IO.File]::ReadAllText($tempOutput) -eq '2345') 'S3 range returned incorrect bytes'
}
finally {
    if ($versionId) { & aws s3api delete-object --bucket $bucket --key $testKey --version-id $versionId --region $Region | Out-Null }
    Remove-Item $tempInput, $tempOutput -Force -ErrorAction SilentlyContinue
}

[ordered]@{
    StackName = $StackName
    Region = $Region
    Bucket = $bucket
    CoreStackName = $outputs.CoreStackName
    Contract = $outputs.BootstrapContractVersion
    VerifiedOutputs = $requiredOutputs.Count
    Result = 'PASS'
} | ConvertTo-Json
