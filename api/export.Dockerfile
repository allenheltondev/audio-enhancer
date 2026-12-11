# The export worker (src/export-lambda.ts): the Node 24 Lambda image plus ffmpeg. Built by `sam build`.
# It runs on arm64 like the other functions (Globals in template.yaml). To go back to x86_64, change Architectures
# there and build with:
#   --build-arg FFMPEG_ARCH=x64
#   --build-arg FFMPEG_SHA256=bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa
#   --build-arg FFPROBE_SHA256=25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067
FROM public.ecr.aws/lambda/nodejs:24 AS build
WORKDIR /build
# Static ffmpeg and ffprobe for Linux (7.0.2 GPL builds with libmp3lame, from the ffmpeg-static
# project's GitHub release b6.1.1), pinned by checksum. The defaults are the arm64 builds.
ARG FFMPEG_RELEASE=https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1
ARG FFMPEG_ARCH=arm64
ARG FFMPEG_SHA256=754a678672298bc68156adff58aa7385a592c2b30b1d0ae8750c45c915c4bac0
ARG FFPROBE_SHA256=2ab6aba60ee84412dff9188720703376cb4e7aaf7e0b5e43aa8249f2acae5bf8
RUN curl -fsSLo ffmpeg.gz ${FFMPEG_RELEASE}/ffmpeg-linux-${FFMPEG_ARCH}.gz && \
    curl -fsSLo ffprobe.gz ${FFMPEG_RELEASE}/ffprobe-linux-${FFMPEG_ARCH}.gz && \
    printf '%s\n' "${FFMPEG_SHA256}  ffmpeg.gz" "${FFPROBE_SHA256}  ffprobe.gz" | sha256sum -c - && \
    for tool in ffmpeg ffprobe; do \
      node -e 'process.stdin.pipe(require("node:zlib").createGunzip()).pipe(process.stdout)' < $tool.gz > $tool && chmod +x $tool; \
    done
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npx esbuild src/export-lambda.ts --bundle --platform=node --target=node24 --format=esm --outfile=dist/export-lambda.mjs \
    --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'

FROM public.ecr.aws/lambda/nodejs:24
COPY --from=build /build/ffmpeg /build/ffprobe /usr/local/bin/
COPY --from=build /build/dist/export-lambda.mjs ${LAMBDA_TASK_ROOT}/
CMD ["export-lambda.handler"]
