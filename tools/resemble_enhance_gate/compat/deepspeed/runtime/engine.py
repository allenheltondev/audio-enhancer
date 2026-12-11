class DeepSpeedEngine:
    """Import-only base; inference never constructs this training engine."""

    def __init__(self, *args, **kwargs):
        raise RuntimeError("DeepSpeed training is unavailable in the inference-only gate")
