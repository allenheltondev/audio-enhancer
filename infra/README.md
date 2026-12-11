# Studio minimal bootstrap

`template.yaml` is the Task 1.3 bootstrap. Deploy it with:

```powershell
./scripts/deploy-studio-bootstrap.ps1
./scripts/verify-studio-bootstrap.ps1
```

The deployment is intentionally fail-fast. `SharedCoreContract` describes the configured `CoreStackName`, requires the exact `studio-shared-v1` output contract below, validates that every output is non-empty and account/Region-consistent, then verifies each live AWS resource. All Studio media, runtime role, and retained log-group resources depend on that check.

| Required core output | Contract |
|---|---|
| `StudioContractVersion` | exactly `studio-shared-v1` |
| `ProjectTableName` / `ProjectTableArn` / `ProjectTableStreamArn` | one live, stream-enabled DynamoDB table |
| `EventBusName` / `EventBusArn` | one live EventBridge bus |
| `KmsKeyArn` | one enabled customer-managed key in the deployment account/Region |
| `UserPoolId` / `UserPoolClientId` | one live Cognito pool and client relationship |

Output names are parameters so a shared stack may retain its established naming convention without weakening validation. Consumer output shape is defined by `bootstrap-output-contract.schema.json`.

## Explicit Task 9.4 boundary

This bootstrap does **not** add lifecycle or noncurrent-version rules, incomplete multipart cleanup, alarms, scans, SBOM generation, policy-as-code, broad application resources, or final least-privilege tightening. Those remain deferred to Task 9.4. The bootstrap includes only baseline encryption/transport controls, the four media key contracts, runtime trust/policies, and explicit retained log groups needed to unblock the next deployable slices.
