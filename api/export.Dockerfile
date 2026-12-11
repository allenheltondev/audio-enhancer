# The export worker (src/export-lambda.ts): the Node 22 Lambda image plus ffmpeg. Built by `sam build`.
FROM public.ecr.aws/lambda/nodejs:22 AS build
WORKDIR /build
# Static ffmpeg and ffprobe for Linux x64 (7.0.2 GPL builds with libmp3lame, from the ffmpeg-static
# project's GitHub release b6.1.1), pinned by checksum.
ARG FFMPEG_RELEASE=https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1
RUN curl -fsSLo ffmpeg.gz ${FFMPEG_RELEASE}/ffmpeg-linux-x64.gz && \
    curl -fsSLo ffprobe.gz ${FFMPEG_RELEASE}/ffprobe-linux-x64.gz && \
    printf '%s\n' \
      "bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa  ffmpeg.gz" \
      "25d9b6ccb05e3d9de9e04e31e2506d8dd7f9f0418981965ac6df12e8d3afd067  ffprobe.gz" | sha256sum -c - && \
    for tool in ffmpeg ffprobe; do \
      node -e 'process.stdin.pipe(require("node:zlib").createGunzip()).pipe(process.stdout)' < $tool.gz > $tool && chmod +x $tool; \
    done
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npx esbuild src/export-lambda.ts --bundle --platform=node --target=node22 --format=esm --outfile=dist/export-lambda.mjs \
    --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'

FROM public.ecr.aws/lambda/nodejs:22
COPY --from=build /build/ffmpeg /build/ffprobe /usr/local/bin/
COPY --from=build /build/dist/export-lambda.mjs ${LAMBDA_TASK_ROOT}/
CMD ["export-lambda.handler"]
