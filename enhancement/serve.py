"""SageMaker container: POST /invocations with an audio file body, get enhanced FLAC back.

With an async endpoint SageMaker reads the input from S3 and writes the response to S3,
so this server never talks to AWS itself.
"""
from __future__ import annotations

import logging
import tempfile
import threading
import time
from pathlib import Path

import torch
from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response

from enhancer import UnreadableAudio, enhance_file

logging.basicConfig(level="INFO", format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger("enhancement")
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
_gpu = threading.Lock()


def _enhance(source: Path, destination: Path) -> None:
    with _gpu:
        enhance_file(source, destination)


@app.get("/ping")
def ping():
    if not torch.cuda.is_available():
        logger.error("PyTorch (CUDA %s) cannot use a GPU on this host", torch.version.cuda)
        return JSONResponse(status_code=503, content={"status": "no GPU"})
    return {"status": "ok"}


@app.post("/invocations")
async def invocations(request: Request):
    with tempfile.TemporaryDirectory() as directory:
        source, destination = Path(directory) / "input", Path(directory) / "output.flac"
        with source.open("wb") as stream:
            async for chunk in request.stream():
                stream.write(chunk)
        started = time.perf_counter()
        try:
            await run_in_threadpool(_enhance, source, destination)
        except UnreadableAudio as error:
            logger.warning("unreadable input: %s", error)
            return JSONResponse(status_code=422, content={"error": "UNREADABLE_AUDIO", "message": str(error)})
        logger.info("enhanced %d input bytes in %.1fs", source.stat().st_size, time.perf_counter() - started)
        return Response(content=destination.read_bytes(), media_type="audio/flac")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8080, workers=1, access_log=False)
