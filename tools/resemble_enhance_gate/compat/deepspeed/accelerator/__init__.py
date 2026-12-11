class _UnusedAccelerator:
    def communication_backend_name(self):
        return "nccl"


def get_accelerator():
    return _UnusedAccelerator()
