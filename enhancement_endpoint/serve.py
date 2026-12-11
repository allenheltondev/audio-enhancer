from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import sys
import threading
from pathlib import Path

import boto3
import numpy as np
import soundfile as sf
import torch
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

from contract import ContractViolation, parse_manifest, validate_audio

PROGRAM = Path(__file__).resolve().parent
MODEL_DIR = Path(os.environ.get("SM_MODEL_DIR", "/opt/ml/model"))
SOURCE_DIR = PROGRAM / "upstream"
COMPAT_DIR = PROGRAM / "compat"
EXPECTED_BUCKET = os.environ["STUDIO_MEDIA_BUCKET"]
MODEL_SHA256 = os.environ["MODEL_ARTIFACT_SHA256"]
IMPLEMENTATION_COMMIT = "8e978149bfe8abab3eb77d965d579a111afdb0ff"
INFERENCE = {"nfe": 4, "solver": "midpoint", "lambd": 0.5, "tau": 0.5, "seed": 20250218}

sys.path.insert(0, str(SOURCE_DIR))
sys.path.insert(0, str(COMPAT_DIR))
logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("studio-enhancement")
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
s3 = boto3.client("s3")
_enhance = None
_model_lock = threading.Lock()


def load_enhancer():
    global _enhance
    if _enhance is None:
        with _model_lock:
            if _enhance is None:
                from resemble_enhance.enhancer.inference import enhance
                _enhance = enhance
    return _enhance


def read_input(request_manifest):
    if request_manifest.bucket != EXPECTED_BUCKET or not request_manifest.key.startswith("enhanced/"):
        raise ContractViolation("input S3 URI is outside the configured enhanced namespace")
    response = s3.get_object(Bucket=request_manifest.bucket, Key=request_manifest.key)
    body = response["Body"].read()
    if hashlib.sha256(body).hexdigest() != request_manifest.input_sha256:
        raise ContractViolation("input SHA-256 mismatch")
    try:
        with sf.SoundFile(io.BytesIO(body)) as stream:
            if stream.format != "WAV" or stream.subtype != "PCM_24":
                raise ContractViolation("input must be PCM-24 WAV")
            samples = stream.read(dtype="float32", always_2d=True)
            sample_rate, channels = stream.samplerate, stream.channels
    except ContractViolation:
        raise
    except Exception as error:
        raise ContractViolation("input is not a decodable WAV") from error
    values = samples[:, 0] if samples.ndim == 2 and samples.shape[1] == 1 else samples
    validate_audio(values, sample_rate, channels, request_manifest.sample_count, "input")
    return np.ascontiguousarray(values, dtype=np.float32)


def run_enhancement(values: np.ndarray, expected_count: int) -> bytes:
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is required; CPU fallback is forbidden")
    torch.manual_seed(INFERENCE["seed"])
    torch.cuda.manual_seed_all(INFERENCE["seed"])
    output, output_rate = load_enhancer()(
        dwav=torch.from_numpy(values), sr=44_100, device=torch.device("cuda"),
        nfe=INFERENCE["nfe"], solver=INFERENCE["solver"], lambd=INFERENCE["lambd"],
        tau=INFERENCE["tau"], run_dir=MODEL_DIR,
    )
    result = output.detach().cpu().numpy().astype(np.float32, copy=False)
    validate_audio(result, int(output_rate), 1, expected_count, "model output")
    buffer = io.BytesIO()
    sf.write(buffer, result, output_rate, format="WAV", subtype="PCM_24")
    encoded = buffer.getvalue()
    with sf.SoundFile(io.BytesIO(encoded)) as check:
        if check.format != "WAV" or check.subtype != "PCM_24":
            raise ContractViolation("encoded output format drifted from PCM-24 WAV")
        round_trip = check.read(dtype="float32", always_2d=True)
        validate_audio(round_trip[:, 0], check.samplerate, check.channels, expected_count, "encoded output")
    return encoded


@app.exception_handler(ContractViolation)
async def contract_error(_request: Request, error: ContractViolation):
    logger.warning("contract_rejected error=%s", str(error))
    return JSONResponse(status_code=422, content={"error": "CONTRACT_VIOLATION", "message": str(error)})


@app.get("/ping")
def ping():
    required = [MODEL_DIR / "hparams.yaml", MODEL_DIR / "ds/G/latest",
                MODEL_DIR / "ds/G/default/mp_rank_00_model_states.pt"]
    if not torch.cuda.is_available() or any(not path.is_file() for path in required):
        return JSONResponse(status_code=503, content={"status": "unavailable"})
    return {"status": "ok", "implementationCommit": IMPLEMENTATION_COMMIT,
            "modelArtifactSha256": MODEL_SHA256}


@app.post("/invocations")
async def invocations(request: Request):
    content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if content_type != "application/json":
        raise ContractViolation("Content-Type must be application/json")
    try:
        manifest = json.loads(await request.body())
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ContractViolation("request body must be UTF-8 JSON") from error
    parsed = parse_manifest(manifest)
    logger.info("request_started request_id=%s sample_count=%d", parsed.request_id, parsed.sample_count)
    values = read_input(parsed)
    encoded = run_enhancement(values, parsed.sample_count)
    logger.info("request_completed request_id=%s sample_count=%d output_sha256=%s",
                parsed.request_id, parsed.sample_count, hashlib.sha256(encoded).hexdigest())
    return Response(content=encoded, media_type="audio/wav",
                    headers={"X-Studio-Request-Id": parsed.request_id,
                             "X-Studio-Sample-Count": str(parsed.sample_count)})


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8080, workers=1, access_log=False)
