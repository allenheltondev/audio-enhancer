from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from .core import EVIDENCE_CLASSIFICATION, build_contract_wav, inspect_contract_wav, sha256_hex

REPO_ROOT = Path(__file__).resolve().parents[2]
WORK_DIR = Path(__file__).resolve().parent / "work"
EVIDENCE_DIR = REPO_ROOT / "evidence" / "transcribe-media-smoke"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def aws_json(arguments: list[str]) -> dict:
    completed = subprocess.run(
        ["aws", *arguments, "--output", "json"],
        check=False,
        capture_output=True,
        text=True,
    )
    if completed.returncode:
        detail = completed.stderr.strip() or completed.stdout.strip()
        raise RuntimeError(f"aws {' '.join(arguments[:2])} failed: {detail}")
    return json.loads(completed.stdout or "{}")


def compact_job(job: dict) -> dict:
    return {
        key: job[key]
        for key in (
            "TranscriptionJobName",
            "TranscriptionJobStatus",
            "LanguageCode",
            "MediaSampleRateHertz",
            "MediaFormat",
            "CreationTime",
            "StartTime",
            "CompletionTime",
            "FailureReason",
            "Settings",
        )
        if key in job
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--region", required=True)
    parser.add_argument("--language-code", default="en-US")
    parser.add_argument("--max-speaker-labels", type=int, default=2)
    parser.add_argument("--vocabulary-name")
    parser.add_argument("--timeout-seconds", type=int, default=300)
    return parser.parse_args()


def run(args: argparse.Namespace) -> tuple[dict, bytes | None]:
    started_at = utc_now()
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    caller = aws_json(["sts", "get-caller-identity"])
    account = caller["Account"]
    bucket = f"studio-transcribe-smoke-{account}-{run_id.lower()}"
    object_key = f"non-authoritative/{run_id}/contract-smoke.wav"
    job_name = f"studio-transcribe-smoke-{run_id.lower()}"

    WORK_DIR.mkdir(parents=True, exist_ok=True)
    wav_path = WORK_DIR / f"{run_id}.wav"
    request_path = WORK_DIR / f"{run_id}-request.json"
    wav = build_contract_wav()
    contract = inspect_contract_wav(wav)
    wav_path.write_bytes(wav)

    settings: dict[str, object] = {
        "ShowSpeakerLabels": True,
        "MaxSpeakerLabels": args.max_speaker_labels,
    }
    vocabulary_evidence: dict[str, object]
    if args.vocabulary_name:
        vocabulary = aws_json(
            [
                "transcribe",
                "get-vocabulary",
                "--region",
                args.region,
                "--vocabulary-name",
                args.vocabulary_name,
            ]
        )
        if vocabulary.get("VocabularyState") != "READY":
            raise RuntimeError("selected vocabulary is not READY")
        settings["VocabularyName"] = args.vocabulary_name
        vocabulary_evidence = {
            "included": True,
            "name": args.vocabulary_name,
            "state": vocabulary["VocabularyState"],
            "languageCode": vocabulary.get("LanguageCode"),
        }
    else:
        vocabulary_evidence = {
            "included": False,
            "reason": "No pinned vocabulary is deployed or named by this pre-bootstrap task.",
        }

    request = {
        "TranscriptionJobName": job_name,
        "LanguageCode": args.language_code,
        "MediaSampleRateHertz": contract.sample_rate_hz,
        "MediaFormat": "wav",
        "Media": {"MediaFileUri": f"s3://{bucket}/{object_key}"},
        "Settings": settings,
    }
    request_path.write_text(json.dumps(request, indent=2), encoding="utf-8")

    cleanup: list[dict[str, object]] = []
    terminal_job: dict = {}
    provider_result: bytes | None = None
    try:
        create = ["s3api", "create-bucket", "--region", args.region, "--bucket", bucket]
        if args.region != "us-east-1":
            create += ["--create-bucket-configuration", f"LocationConstraint={args.region}"]
        aws_json(create)
        aws_json(
            [
                "s3api",
                "put-public-access-block",
                "--region",
                args.region,
                "--bucket",
                bucket,
                "--public-access-block-configuration",
                "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true",
            ]
        )
        aws_json(
            [
                "s3api",
                "put-object",
                "--region",
                args.region,
                "--bucket",
                bucket,
                "--key",
                object_key,
                "--body",
                str(wav_path),
                "--content-type",
                "audio/wav",
            ]
        )
        aws_json(
            [
                "transcribe",
                "start-transcription-job",
                "--region",
                args.region,
                "--cli-input-json",
                f"file://{request_path}",
            ]
        )

        deadline = time.monotonic() + args.timeout_seconds
        while time.monotonic() < deadline:
            response = aws_json(
                [
                    "transcribe",
                    "get-transcription-job",
                    "--region",
                    args.region,
                    "--transcription-job-name",
                    job_name,
                ]
            )
            terminal_job = response["TranscriptionJob"]
            if terminal_job["TranscriptionJobStatus"] in {"COMPLETED", "FAILED"}:
                break
            time.sleep(5)
        else:
            raise TimeoutError(f"Transcribe job did not finish within {args.timeout_seconds} seconds")

        transcript_uri = terminal_job.get("Transcript", {}).get("TranscriptFileUri")
        if terminal_job["TranscriptionJobStatus"] == "COMPLETED" and transcript_uri:
            with urllib.request.urlopen(transcript_uri, timeout=30) as response:
                provider_result = response.read()
    finally:
        for operation, command in (
            (
                "delete source object",
                ["s3api", "delete-object", "--region", args.region, "--bucket", bucket, "--key", object_key],
            ),
            ("delete temporary bucket", ["s3api", "delete-bucket", "--region", args.region, "--bucket", bucket]),
        ):
            try:
                aws_json(command)
                cleanup.append({"operation": operation, "succeeded": True})
            except Exception as error:
                cleanup.append({"operation": operation, "succeeded": False, "error": str(error)})

    provider_summary: dict[str, object] = {"retrieved": provider_result is not None}
    if provider_result is not None:
        parsed = json.loads(provider_result)
        results = parsed.get("results", {})
        provider_summary.update(
            {
                "sha256": sha256_hex(provider_result),
                "bytes": len(provider_result),
                "itemCount": len(results.get("items") or []),
                "transcriptCount": len(results.get("transcripts") or []),
                "speakerSegmentCount": len((results.get("speaker_labels") or {}).get("segments") or []),
            }
        )

    status = terminal_job.get("TranscriptionJobStatus", "UNKNOWN")
    evidence = {
        "schemaVersion": 1,
        "classification": EVIDENCE_CLASSIFICATION,
        "requirementScope": "5.1 feasibility smoke only",
        "runId": run_id,
        "startedAt": started_at,
        "completedAt": utc_now(),
        "outcome": "PASS" if status == "COMPLETED" else "FAIL",
        "providerAcceptedMedia": status == "COMPLETED",
        "source": {
            "construction": "Hand-built deterministic RIFF/WAVE header and signed PCM samples; no Transcription_Audio derivation.",
            "sha256": sha256_hex(wav),
            "bytes": len(wav),
            "audioFormat": "PCM_INTEGER",
            "channels": contract.channels,
            "sampleRateHz": contract.sample_rate_hz,
            "bitsPerSample": contract.bits_per_sample,
            "sampleCount": contract.sample_count,
        },
        "sandbox": {
            "accountId": account,
            "callerArn": caller["Arn"],
            "region": args.region,
            "temporarySourceUri": request["Media"]["MediaFileUri"],
            "sourceCleanedUp": all(item["succeeded"] for item in cleanup),
            "cleanup": cleanup,
        },
        "selectedAsynchronousSettings": {
            "languageCode": args.language_code,
            "mediaFormat": "wav",
            "mediaSampleRateHertz": contract.sample_rate_hz,
            "showSpeakerLabels": True,
            "maxSpeakerLabels": args.max_speaker_labels,
            "vocabulary": vocabulary_evidence,
        },
        "request": request,
        "awsResult": compact_job(terminal_job),
        "providerResult": provider_summary,
        "authoritativeClaims": {
            "requirement2_10": False,
            "requirement2_11": False,
            "requirement2_12": False,
            "requirement5_11": False,
        },
        "limitations": [
            "This result is non-authoritative feasibility evidence only.",
            "The WAV was synthesized directly and did not exercise Working_Audio-to-Transcription_Audio derivation or lineage.",
            "No equal-index Source_Time, Sample_Count derivation, converter, dither, quantization, or manifest acceptance contract was tested.",
            "The authoritative day-one sandbox compatibility gate in Requirement 5.11 remains outstanding.",
            "Vocabulary behavior was not exercised unless selectedAsynchronousSettings.vocabulary.included is true.",
        ],
    }
    return evidence, provider_result


def main() -> int:
    args = parse_args()
    if not 2 <= args.max_speaker_labels <= 30:
        raise SystemExit("--max-speaker-labels must be between 2 and 30")
    evidence, provider_result = run(args)
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    run_id = evidence["runId"]
    evidence_path = EVIDENCE_DIR / f"{run_id}.json"
    provider_path = EVIDENCE_DIR / f"{run_id}-provider-result.json"
    if provider_result is not None:
        provider_path.write_bytes(provider_result)
        evidence["providerResult"]["localPath"] = str(provider_path.relative_to(REPO_ROOT)).replace("\\", "/")
    serialized = json.dumps(evidence, indent=2, sort_keys=True) + "\n"
    evidence_path.write_text(serialized, encoding="utf-8")
    (EVIDENCE_DIR / "latest.json").write_text(serialized, encoding="utf-8")
    print(serialized)
    print(f"Evidence: {evidence_path}")
    return 0 if evidence["outcome"] == "PASS" else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        print(f"Smoke test failed before evidence completion: {error}", file=sys.stderr)
        sys.exit(2)
