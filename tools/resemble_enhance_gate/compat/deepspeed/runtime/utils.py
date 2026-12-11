def clip_grad_norm_(*args, **kwargs):
    raise RuntimeError("gradient operations are unavailable in the inference-only gate")
