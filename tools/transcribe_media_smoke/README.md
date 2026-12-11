# Amazon Transcribe media smoke test

This harness performs Task 1.2's cheap, **non-authoritative feasibility smoke test**. It hand-builds a deterministic mono 44,100 Hz/16-bit integer PCM WAV, uploads it to an isolated temporary S3 bucket, submits an asynchronous Amazon Transcribe batch job, waits for a terminal result, persists evidence, and removes the temporary S3 object and bucket.

It uses the selected sandbox contract from the design: WAV media, explicit 44,100 Hz sample rate, `en-US`, speaker labels enabled, and the default maximum of two speakers. Pass `-VocabularyName` only when a pinned, deployed `READY` vocabulary exists. The pre-bootstrap sandbox currently has no such vocabulary, which is recorded in evidence rather than hidden.

## Run

```powershell
./scripts/run-transcribe-media-smoke.ps1
```

Optional settings:

```powershell
./scripts/run-transcribe-media-smoke.ps1 -Region us-east-1 -LanguageCode en-US -MaxSpeakerLabels 2 -VocabularyName my-ready-vocabulary
```

Immutable UTC evidence and the downloaded provider result are written under `evidence/transcribe-media-smoke/`; `latest.json` mirrors the latest evidence record. Generated local WAV and request files are ignored under `tools/transcribe_media_smoke/work/`.

## Scope limitation

A pass means only that Amazon Transcribe accepted and completed this directly synthesized media/settings combination. It does not derive `Transcription_Audio`, validate lineage or manifests, prove equal-index Source_Time or Sample_Count preservation, validate converter/dither/quantization provenance, or satisfy the authoritative day-one gate. It therefore proves neither Requirements 2.10–2.12 nor Requirement 5.11.
