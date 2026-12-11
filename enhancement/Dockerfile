FROM pytorch/pytorch:2.1.1-cuda12.1-cudnn8-runtime

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 RESEMBLE_ASSETS=/opt/resemble
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/program
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY assets.py enhancer.py serve.py ./
COPY compat/ ./compat/
# Bake the pinned source and weights into the image so the endpoint needs no model artifact.
RUN python assets.py /opt/resemble \
 && python -c "import enhancer; enhancer._upstream()"

EXPOSE 8080
ENTRYPOINT ["python", "serve.py"]
