# The deployment script resolves BASE_IMAGE to an immutable digest before build.
ARG BASE_IMAGE=pytorch/pytorch:2.1.1-cuda12.1-cudnn8-runtime
FROM ${BASE_IMAGE}

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/opt/program:/opt/program/upstream:/opt/program/compat \
    SM_MODEL_DIR=/opt/ml/model

WORKDIR /opt/program
COPY requirements-runtime.txt ./
RUN pip install --no-cache-dir --requirement requirements-runtime.txt
COPY contract.py serve.py ./
COPY upstream/ ./upstream/
COPY compat/ ./compat/
RUN python -c "import tabulate; from resemble_enhance.enhancer.inference import enhance; print(enhance.__module__, tabulate.__version__)"

EXPOSE 8080
ENTRYPOINT ["python", "serve.py"]
