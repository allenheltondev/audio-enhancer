"""CloudFormation custom resource that validates the shared rsc-core contract."""
from __future__ import annotations

import json
import logging
import urllib.request
from dataclasses import dataclass
from typing import Any, Mapping

import boto3

LOG = logging.getLogger()
LOG.setLevel(logging.INFO)

REQUIRED_IMPORTS = (
    "ProjectTableName",
    "ProjectTableArn",
    "ProjectTableStreamArn",
    "EventBusName",
    "EventBusArn",
    "KmsKeyArn",
    "UserPoolId",
    "UserPoolClientId",
)


class ContractError(ValueError):
    """Raised when a shared output is missing or points at the wrong resource."""


@dataclass(frozen=True)
class ExpectedContext:
    account_id: str
    region: str
    contract_version: str


def require_outputs(
    outputs: list[Mapping[str, str]],
    names: Mapping[str, str],
    version_output_name: str,
    expected_version: str,
) -> dict[str, str]:
    by_name = {item["OutputKey"]: item.get("OutputValue", "") for item in outputs}
    missing = [output_name for output_name in [version_output_name, *names.values()] if not by_name.get(output_name)]
    if missing:
        raise ContractError(f"shared stack is missing required non-empty outputs: {', '.join(sorted(missing))}")
    actual_version = by_name[version_output_name]
    if actual_version != expected_version:
        raise ContractError(
            f"shared contract version mismatch: expected {expected_version!r}, got {actual_version!r}"
        )
    return {logical_name: by_name[output_name] for logical_name, output_name in names.items()}


def expected_arn(service: str, region: str, account_id: str, resource: str) -> str:
    return f"arn:aws:{service}:{region}:{account_id}:{resource}"

def validate_import_shapes(values: Mapping[str, str], context: ExpectedContext) -> None:
    table_arn = expected_arn(
        "dynamodb", context.region, context.account_id, f"table/{values['ProjectTableName']}"
    )
    if values["ProjectTableArn"] != table_arn:
        raise ContractError("ProjectTableName and ProjectTableArn do not identify the same regional table")
    stream_prefix = f"{table_arn}/stream/"
    if not values["ProjectTableStreamArn"].startswith(stream_prefix):
        raise ContractError("ProjectTableStreamArn is not a stream of the imported ProjectTableArn")

    bus_arn = expected_arn(
        "events", context.region, context.account_id, f"event-bus/{values['EventBusName']}"
    )
    if values["EventBusArn"] != bus_arn:
        raise ContractError("EventBusName and EventBusArn do not identify the same regional bus")

    kms_prefix = expected_arn("kms", context.region, context.account_id, "key/")
    if not values["KmsKeyArn"].startswith(kms_prefix):
        raise ContractError("KmsKeyArn must identify a customer-managed key in this account and Region")

    pool_prefix = f"{context.region}_"
    if not values["UserPoolId"].startswith(pool_prefix):
        raise ContractError("UserPoolId must identify a user pool in the deployment Region")


def validate_table_contract(table: Mapping[str, Any], ttl: Mapping[str, Any]) -> None:
    key_schema = {(item.get("AttributeName"), item.get("KeyType")) for item in table.get("KeySchema", [])}
    if key_schema != {("pk", "HASH"), ("sk", "RANGE")}:
        raise ContractError("imported DynamoDB table must use string partition key pk and sort key sk")
    attributes = {item.get("AttributeName"): item.get("AttributeType") for item in table.get("AttributeDefinitions", [])}
    if attributes.get("pk") != "S" or attributes.get("sk") != "S":
        raise ContractError("imported DynamoDB pk and sk keys must be strings")
    stream = table.get("StreamSpecification", {})
    if not stream.get("StreamEnabled"):
        raise ContractError("imported DynamoDB table stream is disabled")
    if stream.get("StreamViewType") != "NEW_AND_OLD_IMAGES":
        raise ContractError("imported DynamoDB stream must expose NEW_AND_OLD_IMAGES")
    description = ttl.get("TimeToLiveDescription", {})
    if description.get("TimeToLiveStatus") not in {"ENABLED", "ENABLING"} or description.get("AttributeName") != "ttl":
        raise ContractError("imported DynamoDB table must enable TTL on attribute ttl")


def validate_live_resources(values: Mapping[str, str], clients: Mapping[str, Any]) -> None:
    table = clients["dynamodb"].describe_table(TableName=values["ProjectTableName"])["Table"]
    if table.get("TableArn") != values["ProjectTableArn"]:
        raise ContractError("live DynamoDB table ARN does not match the imported output")
    stream = table.get("LatestStreamArn")
    if stream != values["ProjectTableStreamArn"]:
        raise ContractError("live DynamoDB latest stream ARN does not match the imported output")
    ttl = clients["dynamodb"].describe_time_to_live(TableName=values["ProjectTableName"])
    validate_table_contract(table, ttl)

    bus = clients["events"].describe_event_bus(Name=values["EventBusName"])
    if bus.get("Arn") != values["EventBusArn"]:
        raise ContractError("live EventBridge bus ARN does not match the imported output")

    key = clients["kms"].describe_key(KeyId=values["KmsKeyArn"])["KeyMetadata"]
    if key.get("Arn") != values["KmsKeyArn"] or key.get("KeyState") != "Enabled":
        raise ContractError("imported KMS key is not the expected enabled key")
    if key.get("KeyManager") != "CUSTOMER":
        raise ContractError("imported KMS key is not customer managed")

    pool = clients["cognito"].describe_user_pool(UserPoolId=values["UserPoolId"])["UserPool"]
    if pool.get("Id") != values["UserPoolId"]:
        raise ContractError("live Cognito user pool does not match the imported output")
    app_client = clients["cognito"].describe_user_pool_client(
        UserPoolId=values["UserPoolId"], ClientId=values["UserPoolClientId"]
    )["UserPoolClient"]
    if app_client.get("ClientId") != values["UserPoolClientId"]:
        raise ContractError("live Cognito app client does not match the imported output")

def _send(event: Mapping[str, Any], context: Any, status: str, data: Mapping[str, str], reason: str) -> None:
    body = json.dumps(
        {
            "Status": status,
            "Reason": reason[:1024],
            "PhysicalResourceId": event.get("PhysicalResourceId", f"studio-core-contract-{context.log_stream_name}"),
            "StackId": event["StackId"],
            "RequestId": event["RequestId"],
            "LogicalResourceId": event["LogicalResourceId"],
            "NoEcho": False,
            "Data": data,
        }
    ).encode("utf-8")
    request = urllib.request.Request(
        event["ResponseURL"], data=body, method="PUT", headers={"content-type": "", "content-length": str(len(body))}
    )
    with urllib.request.urlopen(request, timeout=10):
        pass


def handler(event: Mapping[str, Any], context: Any) -> None:
    LOG.info("validating shared contract for request type %s", event.get("RequestType"))
    if event.get("RequestType") == "Delete":
        _send(event, context, "SUCCESS", {}, "delete does not require the upstream contract")
        return

    try:
        props = event["ResourceProperties"]
        names = {name: props[f"{name}OutputName"] for name in REQUIRED_IMPORTS}
        cloudformation = boto3.client("cloudformation")
        stacks = cloudformation.describe_stacks(StackName=props["CoreStackName"])["Stacks"]
        if len(stacks) != 1:
            raise ContractError("configured CoreStackName did not resolve to exactly one stack")
        values = require_outputs(
            stacks[0].get("Outputs", []),
            names,
            props["ContractVersionOutputName"],
            props["ExpectedContractVersion"],
        )
        caller = boto3.client("sts").get_caller_identity()
        expected = ExpectedContext(
            account_id=caller["Account"],
            region=boto3.session.Session().region_name or "",
            contract_version=props["ExpectedContractVersion"],
        )
        validate_import_shapes(values, expected)
        clients = {
            "dynamodb": boto3.client("dynamodb"),
            "events": boto3.client("events"),
            "kms": boto3.client("kms"),
            "cognito": boto3.client("cognito-idp"),
        }
        validate_live_resources(values, clients)
        values = {**values, "ContractVersion": expected.contract_version, "CoreStackName": props["CoreStackName"]}
        _send(event, context, "SUCCESS", values, "shared contract verified")
    except Exception as error:  # CloudFormation must receive a terminal response for every error.
        LOG.exception("shared contract validation failed")
        _send(event, context, "FAILED", {}, f"shared contract validation failed: {error}")
