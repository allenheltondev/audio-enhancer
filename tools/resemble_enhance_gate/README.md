# Local-GPU Resemble Enhance go/no-go gate

This is the design-killing feasibility gate for Requirements 6.5–6.8. It runs the official Resemble Enhance implementation at commit `8e978149bfe8abab3eb77d965d579a111afdb0ff`, verifies the published model SHA-256, removes AWS variables from the child process, makes no AWS calls, and refuses CPU fallback.

## Run

```powershell
./scripts/setup-resemble-enhance-gate.ps1
./scripts/run-resemble-enhance-gate.ps1
```

Setup creates an ignored Python 3.11 environment, checks out the exact implementation commit, verifies the 713 MB model, and acquires two checksum-pinned real speech WAVs. The fixtures come from `voxserv/audio_quality_testing_samples` commit `bbc4841...`, which attributes the original recordings to their Freesound authors under Creative Commons licenses. Cached audio, model, source, and working WAV files are not committed.

The import-only DeepSpeed compatibility package exists because upstream imports training code from its inference module and DeepSpeed 0.12.4 cannot build on Windows. Every shim operation raises; only imports are allowed. Windows also maps the published YAML's Python-specific `PosixPath` tag to `WindowsPath`; inference is unchanged.

## Investigation design

Each complete PCM-16 or PCM-24 real WAV is first sent to the model as one unchunked request. The same complete source is then partitioned into exact non-overlapping two-second cores at three context sizes: 0.5, 2, and 5 seconds. This exercises full contexts and source-start/source-end truncation. The five-second context is the selected gate setting; smaller settings remain recorded sensitivity evidence. Every model invocation resets the same pinned seed, and model, commit, solver, NFE, lambda, and tau remain fixed.

Every raw response, written request output, context trim, and final assembly must preserve exact `Sample_Count`, mono 44,100 Hz finite audio, and PCM-24 output. No path may pad, truncate, time-stretch, or repair output. Exact core ranges and hashes are recorded.

Raw-versus-enhanced measurements are diagnostic because nonlinear enhancement can move a broad RMS-envelope correlation argmax without moving events in time. The decisive check compares each chunked/assembled enhanced output with the corresponding unchunked enhanced control. It reports:

- sample-resolution normalized RMS-envelope correlation, zero-lag score, winning-score gain, peak prominence, and the complete confidence-lag interval;
- independent spectral-flux onset landmarks, match ratio, landmark prominence, median offset, 90th-percentile absolute offset, and sign consistency;
- exact PCM identity and difference RMS/peak.

A tiny nonzero argmax is not drift. A timing failure requires a nonzero correlation peak outside the configured zero-containing confidence plateau and independent landmark corroboration. A PASS requires exact PCM identity or both methods supporting equal-index compatibility. Disagreement or insufficient information is `BLOCKED/INDETERMINATE`, never coerced to PASS.

## Evidence and decisions

`evidence/resemble-enhance-gate/latest.json` is the current report. Every run also writes an immutable UTC-named JSON snapshot; prior decision evidence is retained separately. Exit code `0` is PASS, `1` is genuine incompatibility/NO-GO, and `2` is BLOCKED/indeterminate. The report explicitly says whether dependent enhancement work may proceed.
