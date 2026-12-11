# Audio enhancer

Clean up spoken-word recordings in the style of Descript's Studio Sound: remove noise and room
echo and regenerate a fuller voice. The enhancement model is
[Resemble Enhance](https://github.com/resemble-ai/resemble-enhance), pinned to one commit.

| Folder | What it is |
|---|---|
| `enhancement/` | The enhancer: a local CLI and the SageMaker container. Whole file in, whole file out. |
| `api/` | A small Lambda API: upload a recording, start enhancement, poll, download; plus the export worker (`export.Dockerfile`). |
| `template.yaml` | Bucket, tracks table, the API and the export worker (SAM). |
| `enhancement/endpoint.yaml` | SageMaker async GPU endpoint that scales to zero when idle. |

`web/` is a web app with a transcript-synced player, transcript editing and export of the edited audio.

## 1. Hear it on your own recordings first

Do this before deploying anything. It tells you whether the model is good enough.

```powershell
./scripts/setup-local.ps1                      # once; needs uv and ffmpeg
./scripts/enhance-local.ps1 recordings enhanced
```

Any format ffmpeg reads works. Output is mono 44.1 kHz 24-bit WAV. Settings worth trying by ear:

- `--nfe` (default 64): quality steps. Lower is faster; listen for what you lose.
- `--lambd` (default 0.9): how hard to denoise before enhancing. Lower keeps more of the room.
- `--tau` (default 0.5): higher can sound richer but drifts further from the original voice.

It runs on CPU if there is no GPU, at roughly 2x the audio's length for `--nfe 8` and much slower at 64.

## 2. Deploy

```powershell
sam build                      # needs Docker running: the export worker is a container image with ffmpeg
sam deploy --guided            # asks for your Cognito UserPoolId and UserPoolClientId
./scripts/deploy-endpoint.ps1  # builds the GPU image (downloads the model) and creates the endpoint
```

The endpoint costs nothing while idle, but the first job after idle waits several minutes for a
GPU instance to start.

## 3. API

Every request needs `Authorization: <Cognito access token>`.

| Request | Result |
|---|---|
| `POST /tracks` with `{"filename", "contentType"}` | A track plus `upload.url` and `upload.fields` for a browser form POST to S3 (file field last, 1 GB limit) |
| `POST /tracks/{trackId}/enhance` | Starts enhancement once the upload is in S3 |
| `POST /tracks/{trackId}/transcribe` | Starts an Amazon Transcribe job (en-US, 2 speakers) on the upload; 202, or 409 before the upload exists |
| `GET /tracks/{trackId}` | Status (`UPLOADING`, `ENHANCING`, `ENHANCED`, `FAILED`), `transcriptStatus` (`NONE`, `TRANSCRIBING`, `READY`, `FAILED`), `cuts` and download links |
| `PUT /tracks/{trackId}/edits` with `{"cuts": [{"start", "end"}]}` | Saves the cut list (seconds of the original audio; sorted, non-overlapping, at most 5000); returns the track |
| `POST /tracks/{trackId}/export` with `{"format": "mp3" \| "wav", "source"?: "enhanced" \| "raw"}` | Renders the saved edits to a file, with captions when there is a transcript; 202. `source` defaults to enhanced once the track is ENHANCED; 409 before the upload exists or for enhanced audio that does not. While one is running, returns it instead of starting another |
| `GET /tracks` | Your tracks |

Poll `GET /tracks/{trackId}` until the status is `ENHANCED`; `enhancedUrl` is then a FLAC download.
Stereo input is mixed to mono.

Poll the same way for `transcriptStatus`; when it is `READY`, `transcriptUrl` is a JSON file
`{"words": [{"text", "start", "end", "confidence", "speaker"?}]}` with times in seconds.
Media objects expire after 90 days.

`cuts` (`[]` when none) is what the transcript editor removed: ranges of the original audio, in
seconds, sorted and non-overlapping. It is the only edit state stored; the web app derives which
words are deleted from it.

`export` (absent until the first one) is `{status: RUNNING | READY | FAILED, format, source, startedAt,
cutsDigest, audioUrl?, captionsUrl?}`. A worker Lambda with ffmpeg removes the cuts (with a 10 ms
crossfade at each join, so the result is exactly as long as the cuts imply) and writes an MP3 (128k
mono / 192k stereo) or 24-bit WAV at the source's sample rate, and an `.srt` of the kept words timed to
the edited audio. Poll until `READY` for the download links. It renders the cuts saved when it starts:
compare `cutsDigest` with the current cut list to tell whether it is out of date. One still `RUNNING`
after 20 minutes is reported as `FAILED`.

## Run the web app

`web/` is a React + Vite app: upload, enhance, transcribe, and play a track with its transcript
following along. Delete words in the transcript (select them, then Delete) to cut them from playback;
deleted words stay visible struck through and can be restored, and edits save automatically. Export
renders the edits to an MP3 or WAV with captions. Try it without AWS first, against an in-browser fake API with sample audio:

```powershell
cd web; npm install
npm run dev:mock               # http://localhost:5173
```

Against your deployment, copy `web/.env.example` to `web/.env.local` and fill in the stack's
`ApiUrl`, your Cognito hosted UI domain and app client id, then `npm run dev`. The app client must
be public (no secret), allow the authorization code grant with the `openid` and `email` scopes, and
list `http://localhost:5173/` as both a callback and a sign-out URL. `npm run build` writes a static
site to `web/dist`; add its origin to `AllowedOrigins` and to the app client's URLs.
`cd web; npm run verify` typechecks, runs the unit tests and builds.

## Tests

```powershell
cd api; npm install; npm run verify            # API logic, captions, and rendering (runs ffmpeg if installed)
pip install pytest httpx; pytest tests         # server wrapper (in the .venv from setup-local)
```
