# Build the enhancement image, push it to ECR and deploy the SageMaker endpoint.
# Deploy the main stack first (sam build; sam deploy) - this reads its bucket name.
[CmdletBinding()]
param(
    [string]$Region = 'us-east-1',
    [string]$Environment = 'sandbox',
    [string]$AppStackName = 'audio-enhancer-sandbox'
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Repository = "audio-enhancer-$Environment"

$Account = (aws sts get-caller-identity --region $Region --query Account --output text).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Unable to resolve the AWS account.' }
$Bucket = (aws cloudformation describe-stacks --stack-name $AppStackName --region $Region `
    --query "Stacks[0].Outputs[?OutputKey=='MediaBucketName'].OutputValue" --output text).Trim()
if ($LASTEXITCODE -ne 0 -or -not $Bucket) { throw "Stack $AppStackName has no MediaBucketName output; deploy it first." }

$Registry = "$Account.dkr.ecr.$Region.amazonaws.com"
$Tag = [DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
$Image = "$Registry/${Repository}:$Tag"

aws ecr describe-repositories --repository-names $Repository --region $Region 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
    aws ecr create-repository --repository-name $Repository --region $Region | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create the ECR repository.' }
}
docker build -t $Image (Join-Path $Root 'enhancement')
if ($LASTEXITCODE -ne 0) { throw 'Image build failed.' }
aws ecr get-login-password --region $Region | docker login --username AWS --password-stdin $Registry
if ($LASTEXITCODE -ne 0) { throw 'ECR login failed.' }
docker push $Image
if ($LASTEXITCODE -ne 0) { throw 'Image push failed.' }

aws cloudformation deploy --template-file (Join-Path $Root 'enhancement/endpoint.yaml') `
    --stack-name "audio-enhancer-$Environment-endpoint" --region $Region --capabilities CAPABILITY_IAM `
    --no-fail-on-empty-changeset `
    --parameter-overrides "Environment=$Environment" "MediaBucketName=$Bucket" "ImageUri=$Image" "ImageTag=$Tag"
if ($LASTEXITCODE -ne 0) { throw 'Endpoint deployment failed.' }
Write-Host "Deployed endpoint audio-enhancer-$Environment with image $Image"
