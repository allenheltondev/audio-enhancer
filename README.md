# Audio enhancer

Clean up spoken-word recordings in the style of Descript's Studio Sound: remove noise and room
echo and regenerate a fuller voice. The enhancement model is
[Resemble Enhance](https://github.com/resemble-ai/resemble-enhance), pinned to one commit.

| Folder | What it is |
|---|---|
| `enhancement/` | The enhancer: a local CLI and the SageMaker container. Whole file in, whole file out. |
| `api/` | A small Lambda API: upload a recording, start enhancement, poll, download; plus the export worker (`export.Dockerfile`) and the proofreading worker. |
| `template.yaml` | Bucket, tracks table, the API and the export and proofreading workers (SAM). |
| `enhancement/endpoint.yaml` | SageMaker async GPU endpoint that scales to zero when idle. |

`web/` is a web app with a transcript-synced player, transcript editing, proofreading and export of the edited audio.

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
sam deploy --guided            # nothing to type for Cognito: the stack reads it from the shared rsc-core SSM parameters
./scripts/deploy-endpoint.ps1  # builds the GPU image (downloads the model) and creates the endpoint
```

Sign-in comes from the shared `rsc-core` stack, so deploy that first. This stack reads the Cognito
user pool id from its SSM parameter `/readysetcloud/auth/user-pool-id` (the `UserPoolId` parameter
defaults to that name; override it only to point at a different pool) and creates its own public app
client on that pool (`UserPoolClient`, output `UserPoolClientId`). All functions run on arm64: the API and
proofreading on `nodejs24.x`, the export worker on the Node 24 Lambda image with arm64 ffmpeg
(`api/export.Dockerfile` says how to build it for x86_64 instead).

The endpoint costs nothing while idle, but the first job after idle waits several minutes for a
GPU instance to start.

Proofreading calls Claude in Amazon Bedrock. Before deploying, make sure the account has access to
the model in the stack's `ProofreadModelId` parameter (default `us.anthropic.claude-sonnet-5-5`,
a US inference profile). Without it, transcripts still work; proofreading reports FAILED with the reason.
The "Grant deploy permissions" workflow turns the model on: the first call to a Claude model subscribes the
account to it through AWS Marketplace, and the workflow makes that call as the deploy role, so the
proofreading worker needs no Marketplace permissions.

### Production deploy

Pushing to `main` runs `.github/workflows/prod-deploy.yml` (also runnable by hand with *Run workflow*):
it deploys the `audio-enhancer` stack (`sam deploy --config-env prod`), builds `web/` with the stack's
outputs, syncs it to the private web bucket and invalidates CloudFront. The web app is served at
`audio.<BASE_CUSTOM_DOMAIN>` and the API at `api.audio.<BASE_CUSTOM_DOMAIN>`. The first push to `main` after
this was merged attempts a real deploy, so have the prerequisites below in place first. The job runs on an
arm64 GitHub runner (`ubuntu-24.04-arm`) because the export worker is an arm64 container image.
Pull requests run `.github/workflows/ci.yml`: `npm run verify` in `api/` and `web/`, and `cfn-lint`.

One-time prerequisites:

- The shared `rsc-core` stack is deployed in the target account, in `us-east-1` (the workflow's region), so
  `/readysetcloud/auth/user-pool-id` exists.
- An IAM role GitHub can assume through OIDC (the account has the `token.actions.githubusercontent.com`
  identity provider), trusting this repo's `Production` environment, with permission to deploy the stack:
  CloudFormation, IAM roles, Lambda, API Gateway, DynamoDB, S3, ECR, CloudFront, ACM, Route 53, Cognito
  and reading the SSM parameter.
- The Route 53 hosted zone for the base domain (e.g. `readysetcloud.io`). The stack requests and DNS-validates
  its own ACM certificates in that zone. CloudFront only accepts certificates from `us-east-1`, which is
  why the stack and the workflow are pinned to that region.
- Bedrock model access for `ProofreadModelId`, as above.
- The SageMaker endpoint (`enhancement/endpoint.yaml`), which the app deploys do not touch. Run the
  **Deploy enhancement endpoint** workflow (`.github/workflows/deploy-endpoint.yml`) by hand and pick the
  environment: it builds the image, pushes it to ECR and deploys the endpoint `audio-enhancer-<environment>`.
  It asks AWS for the GPU quota (one `ml.g6.xlarge` for endpoint usage) if the account has none, and stops
  until that is approved. Until the endpoint exists, the app says enhancement is not available and
  everything else works.
- The extra permissions the deploy role needs for this app (ECR for the two images, SageMaker, endpoint
  scaling, the quota request) are in `infra/deploy-permissions.yaml`. Run the **Grant deploy permissions**
  workflow once per account, and again when that file changes. If the role may not change its own
  policies, deploy it once with administrator credentials instead:
  `aws cloudformation deploy --template-file infra/deploy-permissions.yaml --stack-name audio-enhancer-deploy-permissions --capabilities CAPABILITY_IAM --parameter-overrides DeployRoleName=<role name>`

GitHub settings (repo *Settings*, then *Environments*, then `Production`):

| Kind | Name | Value |
|---|---|---|
| Secret | `AWS_DEPLOY_ROLE_ARN` | ARN of the OIDC deploy role |
| Variable | `BASE_CUSTOM_DOMAIN` | Parent domain, e.g. `readysetcloud.io` |
| Variable | `HOSTED_ZONE_ID` | Route 53 hosted zone id of that domain |
| Variable | `PUBLISH_BUCKET` | Optional: an existing S3 bucket the Publish button copies finished narrations to, with a public-read ACL. Files are named after the post's slug with underscores for hyphens (`my_post_title.mp3`). Production defaults to `readysetcloud`; set it to `none` to turn publishing off |
| Variable | `PUBLISH_PREFIX` | Optional: a folder in that bucket, e.g. `audio/` |

If either variable is empty the stack deploys without the custom domains and uses the autogenerated
CloudFront and execute-api hostnames (the deploy summary shows them). The secret can instead be a repository
secret.

**Staging.** `.github/workflows/deploy.yml` deploys the same stack with `Environment=staging` on every pull
request to `main` (and on manual dispatch), as Booked does. It needs a `Staging` environment with one secret,
`AWS_DEPLOY_ROLE_ARN`, and no variables: staging has no custom domain, so the web app and API use the
autogenerated hostnames and linking blog posts is off. The stack is named `audio-enhancer` in both, so staging
and production are expected to be separate AWS accounts, each with `rsc-core` deployed. The staging role trusts
`repo:<owner>/audio-enhancer:environment:Staging`.

## 3. API

Every request needs `Authorization: <Cognito ID token>` from the shared user pool, the token the Ready, Set,
Cloud apps already send. The API reads the user from its `sub` claim.

The API and the export worker also send `Track Activity` events (source `audio-enhancer`) to the default
EventBridge bus for rsc-core's badge chest: `recording.enhanced` when an enhancement finishes,
`recording.transcribed` when a transcript is ready and `recording.exported` when an export is ready. Each
carries an id built from the track and the job, so a retry counts once. Badges for these actions must still
be added to rsc-core's catalog (`functions/badges/catalog.json`); until then the events are ignored.

| Request | Result |
|---|---|
| `POST /tracks` with `{"filename", "contentType"}` | A track plus `upload.url` and `upload.fields` for a browser form POST to S3 (file field last, 1 GB limit) |
| `POST /tracks/{trackId}/uploaded` | Called by the web app when the upload to S3 finishes: starts transcription (which proofreading follows) and enhancement by themselves. 409 until the file is in S3. Reading a track whose upload was never reported does the same |
| `POST /tracks/{trackId}/enhance` | Starts enhancement again (the first run starts by itself); 503 when the enhancement service cannot be reached |
| `POST /tracks/{trackId}/transcribe` | Starts an Amazon Transcribe job (en-US, 2 speakers) again (the first starts by itself); 202, 409 before the upload exists, or 503 when Transcribe refuses the job |
| `GET /tracks/{trackId}` | Status (`UPLOADING`, `UPLOADED`, `ENHANCING`, `ENHANCED`, `FAILED`, with `enhanceError` when enhancement could not be started), `transcriptStatus` (`NONE`, `TRANSCRIBING`, `READY`, `FAILED`), `cuts`, `inserts` and download links |
| `PUT /tracks/{trackId}/edits` with `{"cuts": [{"start", "end"}], "inserts"?: [{"at", "duration"}]}` | Saves the edits: the cut list (seconds of the original audio; sorted, non-overlapping, at most 5000) and the added pauses (sorted by `at`, one per point, 0.1 to 5 s each, at most 1000; missing means none); returns the track |
| `GET /tracks/{trackId}/offscript` | For a READY transcript with a linked post: `{offScript: {transcriptRevision, contentId, wordCount, words: [n, ...]}}`, the indices of the words that do not follow the post (below). 409 without a transcript, a linked post or its stored text |
| `POST /tracks/{trackId}/export` with `{"format": "mp3" \| "wav", "source"?: "enhanced" \| "raw"}` | Renders the saved edits to a file, with captions when there is a transcript; 202. `source` defaults to enhanced once the track is ENHANCED; 409 before the upload exists or for enhanced audio that does not. While one is running, returns it instead of starting another |
| `POST /tracks/{trackId}/proofread` | Proofreads the transcript again, from Transcribe's words; 202. 409 until the transcript is READY. While one is running, returns it instead of starting another |
| `DELETE /tracks/{trackId}/proofread` | Reverts all proofreading: the transcript goes back to Transcribe's words and `proofreadStatus` to `NONE`; returns the track |
| `POST /tracks/{trackId}/proofread/revert` with `{"indices": [n, ...]}` | Puts back what Transcribe heard for those corrected words (indices into the transcript's words, which do not change); returns the track. 409 unless proofreading is DONE |
| `GET /tracks` | Your tracks |
| `GET /posts` | Your blog posts in Booked, drafts and scheduled posts included (archived ones are left out), newest first: `{posts: [{contentId, title, publishDate, url, status}]}`. 404 when Booked is not set up |
| `GET /posts/{contentId}/script` | What a narrator reads from that post: `{contentId, title, script, markdown}`. `script` is the post's text without code, images and markup; `markdown` is the post with its shortcodes cleaned up, which the recorder renders. |
| `PUT /tracks/{trackId}/post` with `{"contentId"}` | Links the blog post the recording narrates; returns the track with `post: {contentId, title, url}`. Does not proofread again by itself |
| `DELETE /tracks/{trackId}/post` | Unlinks it; returns the track |

Poll `GET /tracks/{trackId}` until the status is `ENHANCED`; `enhancedUrl` is then a FLAC download.
Stereo input is mixed to mono.

Poll the same way for `transcriptStatus`; when it is `READY`, `transcriptUrl` is a JSON file
`{"words": [{"text", "start", "end", "confidence", "speaker"?, "original"?}]}` with times in seconds.
`original` is present only on words proofreading corrected (below). `transcriptRevision` changes each
time the words are rewritten, so fetch them again when it does.
Media objects expire after 90 days.

`cuts` (`[]` when none) is what the transcript editor removed: ranges of the original audio, in
seconds, sorted and non-overlapping. `inserts` (`[]` when none, and on tracks saved before they existed)
is the silence it added: `{at, duration}`, `at` in seconds of the original audio (the start of the word the
pause comes before), `duration` 0.1 to 5 s. They are the only edit state stored; the web app derives
which words are deleted and which pauses are shortened from them:

- A deleted run of words is cut from its first word's start to the next kept word's start, so the pause
  after it goes too.
- A shortened pause is a cut inside the gap between two words, centered, so what is left of the silence is
  split evenly before and after it (exactly that centered cut, in a gap of 0.5 s or more). Deleting the word
  before a pause already cuts the whole pause, so a pause edit there is dropped rather than counted twice.
- An insert strictly inside a cut is ignored (it would sit in removed audio); one at a cut's edge plays
  there. It is kept in the list, so restoring the words brings it back.
- Any other cut is a timeline cut: a range that need not line up with words (a cough, half a word). On load
  a cut that is exactly what a deleted run or a shortened pause would make is read as that; anything else is
  a timeline cut. Cuts that overlap merge into one timeline cut, and every word wholly inside a cut shows as
  deleted. Restoring such a word takes its own span out of the cut, so the word plays and the rest stays cut.
  When proofreading rewrites the words, timeline cuts keep their times.

`export` (absent until the first one) is `{status: RUNNING | READY | FAILED, format, source, startedAt,
cutsDigest, audioUrl?, captionsUrl?}`. A worker Lambda with ffmpeg removes the cuts (with a 10 ms
crossfade at each join, so the result is exactly as long as the cuts imply), inserts digital silence of
each added pause's length at its place (fading the audio out and in over 5 ms either side, inside the audio,
so the length stays exact: the original, minus the cuts, plus the inserts) and writes an MP3 (128k
mono / 192k stereo) or 24-bit WAV at the source's sample rate, and an `.srt` of the kept words timed to
the edited audio (added pauses shift the captions after them). Poll until `READY` for the download links.
It renders the edits saved when it starts: compare `cutsDigest` (a fingerprint of the cuts and inserts;
with no inserts it is the cut list's alone, so older exports still compare) with the current edits to tell
whether it is out of date. One still `RUNNING`
after 20 minutes is reported as `FAILED`.

## Proofreading

Amazon Transcribe gets most words right but mishears names, product and technical terms and words
that sound alike, and may spell the same name several ways. When a transcript becomes `READY`, the API
starts a proofreading worker (`api/src/proofread*.ts`) that has Claude read the whole transcript and fix
the words that do not fit the rest of it. `proofreadStatus` is `NONE`, `RUNNING`, `DONE` or `FAILED`
(one still `RUNNING` after 20 minutes is reported as `FAILED`), and `corrections` counts the words it changed.

It runs in two passes. The first reads the whole transcript (in parts of 30,000 words for very long
ones) and writes a glossary of names and terms as they should be spelled, with the variants heard,
plus a one-or-two-sentence summary. The second proofreads 300 words at a time, each with the glossary,
the summary and 80 words of read-only context on either side, and asks only for corrections, as
structured output. Four requests run at once; a part that still fails after retries is left as
Transcribe had it, and the run fails only if the glossary or every part fails.

The editor cuts audio by word timings, so corrections are checked in code before they are used: a
correction may change a word's text, or join up to 4 neighboring words of one speaker into one word
("air table" -> "Airtable", which spans both words' times), never add, drop or reorder words. Anything
else the model proposes is dropped and the Transcribe text stands. Each changed word keeps what
Transcribe heard in `original`. Transcribe's words are kept untouched in `words.raw.json`, so running
again always starts from them, and reverting (all, or one word at a time) restores them.

The model is the stack's `ProofreadModelId` parameter (default `us.anthropic.claude-sonnet-5-5`, a US
inference profile called through `bedrock-runtime`, signed with the worker's IAM role). Cost grows with transcript
length: the glossary pass reads the transcript once, the second pass reads it about 1.5 times more
(the context overlaps) plus the glossary for every 300 words (cached after the first request), and the
model's reasoning is billed as output. Expect very roughly 100,000-200,000 tokens for an hour of speech; see
Bedrock's pricing for the model you choose. Change the effort or model in `api/src/proofread-lambda.ts`
and the template to trade quality for cost.

## Linking blog posts (Booked)

Most recordings narrate a blog post kept in Booked, the owner's content app. A track can be linked to its
post: the API fetches the post, reduces its Markdown to what a narrator reads (no code blocks, shortcodes,
images, HTML, tables, URLs or heading and emphasis markup; link text and inline code stay) and stores that
as `transcripts/<user>/<track>/script.json`, next to the transcript.

When a linked track is proofread (linking does not rerun it; the web app offers *Proofread again*), the
script replaces the glossary pass. Each 300-word chunk is matched to the part of the script it was read
from: runs of three words that are rare in the script are anchors, and the stretch of script about as long
as the chunk with the most anchors, plus a margin, is the chunk's excerpt. The model corrects words to the
script's spelling only where the audio clearly says the script's word; anything not in the script
(ad-libs, fillers, rephrasings) stays as transcribed, and the same checks apply to every correction. A
chunk that matches nothing in the script (an ad-lib, a section not in the post) is proofread the usual
way, with a glossary built just for those chunks.

### Off-script audio

With a post linked, `GET /tracks/{trackId}/offscript` finds the words of the transcript that do not line up
with the post's spoken text: probable ad-libs, false starts and retakes. It runs in code (`api/src/offscript.ts`),
no model call, on the current `words.json`, so it follows proofreading, reverts and relinking; the web app
asks again whenever `transcriptRevision` or the post changes. Both sides become normalized tokens (case,
punctuation and apostrophes ignored; fillers like "um" left out). Runs of three tokens rare in the script
are anchors; the longest chain of anchors moving forward in both is the reading path, and where a passage
was read more than once the chain goes through the last take, so every earlier take falls outside it.
Between anchors the tokens are matched with an LCS in small windows (a 60-minute transcript takes well under
a second), where a likely mishearing ("trek" for "trick": same first letter, at most two edits) also counts. It is conservative: only runs of 3 or more unmatched words are flagged, so a misheard word or two
inside a matching sentence never is; fillers neither count nor break a run; and when less than 30% of the
transcript follows the script (the wrong post is linked) nothing is flagged.

Booked is called by the API, server-side (Booked's CORS only allows its own dashboard), with the caller's
own ID token forwarded. Setup:

- Nothing to set in production: with a custom domain, Booked is found at its well-known address,
  `https://api.booked.<BaseCustomDomain>`. Without a custom domain (a sandbox) the feature is off and the web app
  hides it, unless the stack's `BookedApiUrl` parameter is given a URL. `BookedApiUrl=none` turns it off anywhere.
- Add this stack's `UserPoolClientId` output to Booked's `TRUSTED_CLIENT_IDS`, so Booked lets this app read your
  posts (it grants content reads only). Until it does, Booked answers 401/403 and the app says "Booked doesn't
  accept this app's sign-in yet".

### Telling Booked about a narration

Booked shows on a post's page whether it has a narration. It learns that from `Narration Updated` events
(source `audio-enhancer`) this API sends to the default EventBridge bus, the bus the badge chest events use:

```json
{ "userId": "<Cognito sub>", "contentId": "<Booked post id>", "trackId": "<recording id>",
  "status": "recorded | enhanced | published | unlinked", "occurredAt": "2026-01-01T00:00:00.000Z",
  "audioUrl": "https://…", "publishedAt": "2026-01-01T00:00:00.000Z" }
```

Each event says what Booked should hold about one recording for one post: whether it is linked, and the file it
published for that post.

| When | `status` |
| --- | --- |
| The audio of a recording linked to a post has landed, or a recording with audio is linked | `recorded`, or `enhanced` when it already is |
| Its enhancement finishes | `enhanced` |
| It is published | `published` |
| It is unlinked, or linked to a different post | `unlinked`, for the post it left |

- A recording whose upload has not arrived reports nothing: an abandoned upload is not a narration.
- `audioUrl` and `publishedAt` describe the public file and come with any status. A publication belongs to the post
  that was linked when publishing started (`publication.contentId`). If the recording has left that post by the time
  the export finishes, the post still gets the file, with status `unlinked`. `publishedAt` is when the file was
  copied, however much later the event repeats it.
- `occurredAt` is the time saved with the change, never the time of sending, and is later for every later change of
  the same recording, even if the clock stands still. Booked drops an update older than the one it holds.

Changes Booked hears about go through `narrate` in `api/src/app.ts`. Each is written only over the state it was
decided on (`narrated.seq` on the track), so a slow enhancement check cannot report a post that was unlinked
meanwhile and two link changes cannot interleave: the loser reads the track again and decides again. The events
are built from the row as committed and saved on the track (`outbox`) in the same write. They are sent right
after; what could not be sent stays and goes out the next time the recording is read or changed, in order. Booked
ignores a repeat. A reload after losing a turn is a consistent read.

So that a failed send does not wait for someone to open the recording, a track with updates still to send carries
`unsent`, which puts it in the table's sparse `unsent` index. Every 15 minutes the API function runs on a schedule
(`resendNarrations`), reads up to 50 such tracks from the index and sends what they hold.

A request to publish has its own id (`publication.jobId`) and names the export it waits for
(`publication.exportId`). When that export is ready, the first look at the track claims the publication
(`publication.claim`) and only it copies the file and records the outcome. Other looks leave it alone, and a copy
that finishes after its publication was replaced records nothing. A claim older than two minutes belonged to a
request that died, and the next look takes it over.

Booked's side is `functions/narration-updated` in content-tracking. Both stacks must be in the same account and
region. **Deploy Booked's stack first.** An event is forgotten here once EventBridge accepts it, and the bus
accepts events no rule matches, so one sent before Booked's rule exists is lost. Linking the post again on the
recording repeats its state.

The web app links back: a linked post has "Open in Booked", and the header's app switcher lists Booked. The
address is this app's own with `booked` for `audio` (`audio.<domain>` to `booked.<domain>`); set
`VITE_BOOKED_URL` at build time to point elsewhere. Booked opens the recorder on a post with
`#/record/<contentId>` and a recording with `#/tracks/<trackId>`.

## Run the web app

`web/` is a React + Vite app: upload, enhance, transcribe, and play a track with its transcript
following along. Delete words in the transcript (select them, then Delete) to cut them from playback;
deleted words stay visible struck through and can be restored, and edits save automatically. Words
proofreading corrected are underlined; hover or focus one to see what Transcribe heard and revert it.
Every pause of 0.5 s or more shows as a marker with its length (`1.8s`): focus one and press Delete to
shorten it to 0.3 s, or click it (or press Enter) to set the length to keep or restore it. *Shorten long
pauses* trims every pause over 1 s to 0.6 s in one undoable step. *Add pause* in the selection toolbar adds
0.5 s of silence after the selected words (0.1 to 5 s, change or remove it from its `+0.5s` marker);
playback holds there, on Original and Enhanced, and the edited duration counts it. With a blog post linked,
off-script words are highlighted (dashed amber) with a count; *Cut off-script audio* deletes them all in one
undoable step and *Dismiss* hides the highlights for the browser session.

For finer edits, *Timeline* in the player opens a waveform timeline docked above it (closed by default; the
browser remembers the choice). It runs in the original audio's time, so cuts stay visible (shaded: deleted
words red, shortened pauses blue, timeline cuts outlined) and added pauses show as green `+0.5s` markers.
Zoom with the buttons or Ctrl/⌘ + scroll, *Fit* shows the whole recording, and the scroll wheel moves
sideways. Click to jump there (the transcript follows); drag across the waveform to select any stretch of
audio, a cough, a breath or half a word, and press Delete or *Cut* to remove it. Click a cut to select it:
drag its edges, or focus an edge and use the arrow keys (10 ms, Shift for 100 ms), and *Restore* (or Delete on
the focused cut) puts it back. Moving the edges of a deleted-word or shortened-pause cut turns it into a
timeline cut over the new range. Keyboard: focus the waveform, arrows move the playhead, I and O set the
selection's start and end. Every timeline edit is one undo step in the same history as transcript edits,
and saves, plays and exports the same way. The waveform is computed in the browser from the audio (WAV is
read directly; FLAC and MP3 are decoded a couple of MB at a time, so an hour stays at a few hundred MB at
most; other formats are decoded whole only up to 16 MB). If it cannot be drawn, the timeline still shows
the words and edits.
Recordings can be made in the app (`#/record`, or `#/record/<contentId>` to narrate a post, which shows
its text to read). The recorder is a console docked to the bottom of the window: a live waveform, one
record button, the time, a level meter and the microphone as a chip; after a take it plays it back and uploads it. The microphone is opened raw
(the browser's echo cancellation, noise suppression and automatic gain are off) and the take is a 16-bit
mono WAV, saved to IndexedDB every few seconds so a closed tab does not lose it; the recordings page
offers an unfinished take for upload.
A passage of a recording can be recorded again (see [Retakes](#retakes-punch-and-roll)).
Export renders the edits to an MP3 or WAV with captions. The file is leveled to a standard loudness
(-16 LUFS for stereo, -19 for mono, which plays equally loud): one fixed gain from a measuring pass,
with a peak limiter at -1.5 dBFS behind it and no compression. Added pauses are filled with the
recording's own room tone (its quietest half second, looped) in place of digital silence; the player's
preview of an added pause is still silent. It is built on the shared Ready, Set, Cloud
design system and sign-in, [`@readysetcloud/ui`](https://www.npmjs.com/package/@readysetcloud/ui).
Try it without AWS first, against an in-browser fake API and sign-in with sample audio:

```powershell
cd web; npm install
npm run dev:mock               # http://localhost:5173
```

In mock mode the sample transcript comes back with a few seeded Transcribe mistakes ("micro phone",
"quite room") that a simulated proofreading run fixes a few seconds later. Linking the recording to the mock's
post "How to make a home recording sound like a studio" and proofreading again also fixes "trek" and
"soft ware", which only the post's text can settle. The sample has long pauses, a false start ("The trick
is not, the trick is not expensive gear") and an ad-lib that are not in that post; the recording
"Home studio post - narration.wav" is already linked and proofread, so its off-script words show at once
(mock mode runs the API's `offscript.ts` in the browser). Set the sessionStorage key `mock.bookedRefuses` to see
Booked refusing the sign-in.

Sign-in is the shared Ready, Set, Cloud one: the package's sign-in, sign-up and password reset forms
against the shared Cognito user pool, with the session kept in `localStorage` (`rsc:auth`), so someone
already signed in to another RSC app on the same origin (or on `*.readysetcloud.io`) is signed in
here too. There is no hosted UI to set up. The app sends the Cognito **ID token** as the API's bearer
token, so the API's authorizer must accept ID tokens issued to the app's client.

Against your deployment, copy `web/.env.example` to `web/.env.local` and fill in:

| Variable | Value |
| --- | --- |
| `VITE_API_URL` | The stack's `ApiUrl` output |
| `VITE_COGNITO_REGION` | The shared user pool's region (the prefix of its id, e.g. `us-east-1`) |
| `VITE_COGNITO_CLIENT_ID` | The stack's `UserPoolClientId` output |

then `npm run dev`. `npm run build` writes a static site to `web/dist`. The stack's CORS rules allow
`http://localhost:5173` as well as the deployed web origin. `cd web; npm run verify` typechecks, runs the
unit tests and builds.

### Retakes (punch and roll)

To record a passage again, select its words in the transcript and press *Retake*. The page shows the passage
with what is said around it, above the same recorder as for a whole recording (`#/tracks/<id>/retake/<start>-<end>`,
in seconds of the original audio). Press the red button, read, and press it again: that is a take, and there can be any
number of them. The quiet before and after the voice is trimmed off to begin with; *Keep from* and *to* change what is
kept. Each take says how much longer or shorter than the original it is and can be played next to it. *Use this take*
puts it in the passage's place, and *Revert to the original* takes it out again.

- Takes stay in this browser (IndexedDB) until *Discard all*, so none is lost to a reload, a closed tab or a microphone
  the browser refuses. A recording has one retake at a time: going to another passage offers to go back to the takes
  there are, or to discard them.
- *Export WAV and captions* makes both files in the browser, from the recording as it was uploaded. A WAV recording
  keeps its sample rate, and around the retake every sample of a 16-bit one is as it was; the joins get the 10 ms
  crossfade the export worker uses. The captions after the retake move with it. Any other format is decoded whole, so
  only files up to 16 MB can be exported here.
- A take is not transcribed. Its captions are the passage's own words, spread over where the voice is, so they are wrong
  where the passage was reworded.
- The API does not know about takes. *Export* and *Publish* on the recording's page leave them out, there is no MP3 of
  them, and the files made here do not have the cuts and pauses of the transcript. To enhance or publish the result,
  upload it as a new recording.

The steps are in `web/src/punchroll/retakeWorkflow.ts` and the making of the files in `retakeFiles.ts` next to it. Both are
plain TypeScript, tested without a browser.

## Tests

```powershell
cd api; npm install; npm run verify            # API logic, proofreading (with a fake model), captions, and rendering (runs ffmpeg if installed)
cd web; npm install; npm run verify            # typecheck, unit tests (the WAV and captions of a retake among them) and the build
cd web; npx playwright install chromium        # once: the browser for the next one
cd web; npm run test:e2e                       # a retake from the first take to the exported files, in a real browser
pip install pytest httpx; pytest tests         # server wrapper (in the .venv from setup-local)
```

`npm run test:e2e` (`web/e2e/`) starts mock mode on port 5174 and uses the browser's fake microphone, which beeps. It records
two takes, trims and compares them, commits one, reloads with the microphone refused, exports and reverts. It opens the
exported WAV and captions itself and checks them against times worked out from the sample transcript. To watch it, run
`npx playwright test --headed` in `web/`. It needs a browser, so `npm run verify` and CI leave it out.

### Retakes on a real device

No test hears a real voice or sees the browser ask for the microphone. After a change to the recorder or to retakes, go
through this list on each kind of device you support: a computer with the microphone you narrate with, an iPhone or
iPad (Safari) and an Android phone (Chrome).

Browsers only give the microphone to `https` and `localhost`. On the computer `npm run dev:mock` is enough. For an
Android phone on a USB cable, run `adb reverse tcp:5173 tcp:5173` as well and open `http://localhost:5173` on the phone.
An iPhone needs a deployed site. In mock mode every upload gets the sample's transcript, so use one of the recordings
that are already there.

- [ ] **Refuse the microphone.** Open a retake and block the microphone when the browser asks. The page says the browser
      is blocking it and the red button is off. Allow it in the browser's site settings and press *Try again* (some
      browsers want a reload): the level meter follows your voice, and the microphone named is the one you speak into.
- [ ] **Record two takes** you can tell apart, one read well and one slower. Nothing comes out of the speakers while
      you record. Both are listed, and the longer one says so.
- [ ] **Listen.** Each take plays from its first sound to its last, with nothing cut off at either end. *Play the
      original* stops before the next word.
- [ ] **Trim** the first word off a take, play it, and put the word back.
- [ ] **Use a take**, then reload. Close the browser completely and open the page again. Both takes, their trims and the
      one in use are there each time, and both still play.
- [ ] **Refuse the microphone again**, with takes recorded: they are all still there and can be exported.
- [ ] **Export**, and open the WAV in an audio editor. It is as long as the page says, to a tenth of a second. The take is
      in the passage's place, with no click at either end of it, and is about as loud as what is around it.
- [ ] **Captions.** Play the WAV with the `.srt` next to it (VLC finds it by its name). The words are on time before the
      retake, in it, and at the very end.
- [ ] **Revert** and export again: the original is back, to the end.
- [ ] **Use a headset.** Record a take with a Bluetooth one, which records at a lower rate than most microphones. In the
      exported file your voice is as high and as fast as it should be.
- [ ] **Be interrupted** (phones). Lock the screen, or take a call, in the middle of a take. The takes from before it are
      still there, and the next one records.
