"""Inference-only import shim; no DeepSpeed operation is used by Resemble inference."""

class DeepSpeedConfig(dict):
    pass


def init_distributed(*args, **kwargs):
    raise RuntimeError("DeepSpeed training is unavailable in the inference-only gate")
