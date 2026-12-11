"""Unit tests for the Task 1.3 shared import contract. Validates Requirements 12.3-12.5."""
from __future__ import annotations

import sys
import types
import unittest
from pathlib import Path

try:
    import boto3  # noqa: F401
except ModuleNotFoundError:
    sys.modules["boto3"] = types.SimpleNamespace()

sys.path.insert(0, str(Path(__file__).parents[1] / "infra" / "shared_contract_verifier"))
from app import ContractError, ExpectedContext, require_outputs, validate_import_shapes, validate_table_contract  # noqa: E402


NAMES = {
    "ProjectTableName": "ProjectTableName",
    "ProjectTableArn": "ProjectTableArn",
    "ProjectTableStreamArn": "ProjectTableStreamArn",
    "EventBusName": "EventBusName",
    "EventBusArn": "EventBusArn",
    "KmsKeyArn": "KmsKeyArn",
    "UserPoolId": "UserPoolId",
    "UserPoolClientId": "UserPoolClientId",
}


def valid_values() -> dict[str, str]:
    table_arn = "arn:aws:dynamodb:us-east-1:123456789012:table/shared-projects"
    return {
        "ProjectTableName": "shared-projects",
        "ProjectTableArn": table_arn,
        "ProjectTableStreamArn": f"{table_arn}/stream/2026-01-01T00:00:00.000",
        "EventBusName": "shared-events",
        "EventBusArn": "arn:aws:events:us-east-1:123456789012:event-bus/shared-events",
        "KmsKeyArn": "arn:aws:kms:us-east-1:123456789012:key/00000000-0000-0000-0000-000000000000",
        "UserPoolId": "us-east-1_AbCdEf123",
        "UserPoolClientId": "client123",
    }


class SharedContractTests(unittest.TestCase):
    def test_requires_every_named_output_and_exact_contract_version(self) -> None:
        values = valid_values()
        outputs = [{"OutputKey": key, "OutputValue": value} for key, value in values.items()]
        outputs.append({"OutputKey": "StudioContractVersion", "OutputValue": "studio-shared-v1"})
        self.assertEqual(values, require_outputs(outputs, NAMES, "StudioContractVersion", "studio-shared-v1"))

    def test_rejects_missing_output(self) -> None:
        with self.assertRaisesRegex(ContractError, "missing required"):
            require_outputs([], NAMES, "StudioContractVersion", "studio-shared-v1")

    def test_rejects_contract_version_mismatch(self) -> None:
        values = valid_values()
        outputs = [{"OutputKey": key, "OutputValue": value} for key, value in values.items()]
        outputs.append({"OutputKey": "StudioContractVersion", "OutputValue": "obsolete"})
        with self.assertRaisesRegex(ContractError, "version mismatch"):
            require_outputs(outputs, NAMES, "StudioContractVersion", "studio-shared-v1")

    def test_accepts_account_and_region_consistent_arns(self) -> None:
        validate_import_shapes(valid_values(), ExpectedContext("123456789012", "us-east-1", "studio-shared-v1"))

    def test_rejects_cross_account_kms_key(self) -> None:
        values = valid_values()
        values["KmsKeyArn"] = values["KmsKeyArn"].replace("123456789012", "999999999999")
        with self.assertRaisesRegex(ContractError, "customer-managed key"):
            validate_import_shapes(values, ExpectedContext("123456789012", "us-east-1", "studio-shared-v1"))

    def test_accepts_project_store_table_key_stream_and_ttl_contract(self) -> None:
        validate_table_contract(
            {
                "KeySchema": [
                    {"AttributeName": "pk", "KeyType": "HASH"},
                    {"AttributeName": "sk", "KeyType": "RANGE"},
                ],
                "AttributeDefinitions": [
                    {"AttributeName": "pk", "AttributeType": "S"},
                    {"AttributeName": "sk", "AttributeType": "S"},
                ],
                "StreamSpecification": {"StreamEnabled": True, "StreamViewType": "NEW_AND_OLD_IMAGES"},
            },
            {"TimeToLiveDescription": {"TimeToLiveStatus": "ENABLED", "AttributeName": "ttl"}},
        )

    def test_rejects_incompatible_project_store_table_contract(self) -> None:
        base = {
            "KeySchema": [
                {"AttributeName": "pk", "KeyType": "HASH"},
                {"AttributeName": "sk", "KeyType": "RANGE"},
            ],
            "AttributeDefinitions": [
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
            ],
            "StreamSpecification": {"StreamEnabled": True, "StreamViewType": "NEW_AND_OLD_IMAGES"},
        }
        valid_ttl = {"TimeToLiveDescription": {"TimeToLiveStatus": "ENABLED", "AttributeName": "ttl"}}
        for changed, ttl, message in [
            ({**base, "KeySchema": [{"AttributeName": "PK", "KeyType": "HASH"}]}, valid_ttl, "partition key pk"),
            ({**base, "StreamSpecification": {"StreamEnabled": True, "StreamViewType": "KEYS_ONLY"}}, valid_ttl, "NEW_AND_OLD_IMAGES"),
            (base, {"TimeToLiveDescription": {"TimeToLiveStatus": "DISABLED"}}, "TTL"),
        ]:
            with self.subTest(message=message), self.assertRaisesRegex(ContractError, message):
                validate_table_contract(changed, ttl)


if __name__ == "__main__":
    unittest.main()
