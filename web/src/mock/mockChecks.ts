// Stand-ins for the inspection's checks, for `npm run dev:mock`, so that a scan can be tried before there
// are real ones. They look at the words, not at the audio, and find the long pauses and fillers that the
// edits leave in, slowly enough to watch the scan and to cancel it.
import type { EditorCheck } from "../inspection/checks";
import { eachChunk, type CheckContext, type Finding } from "../inspection/runner";
import { LONG_PAUSE, deletedFromCuts, findFillers, findPauses, toEditedTime } from "../transcript/cuts";

const CHUNK_MS = 600;
/** However long the recording, a scan takes no longer than this. */
const SCAN_MS = 15_000;
/** Set this sessionStorage key to make the check for fillers fail, to see a partial result and Retry. */
const FAIL_INSPECTION_KEY = "mock.failInspection";

/** Spends as much time on every chunk as if it had to be decoded. */
async function pretendToListen(ctx: CheckContext) {
  const ms = Math.min(CHUNK_MS, SCAN_MS / ctx.chunks.length);
  await eachChunk(ctx, () => new Promise((resolve) => setTimeout(resolve, ms)));
}

export const mockChecks: readonly EditorCheck[] = [
  {
    id: "pauses",
    label: "long pauses",
    async run(ctx, { words, cuts, inserts }) {
      if (!words) throw new Error("There is no transcript.");
      await pretendToListen(ctx);
      const played = (seconds: number) => toEditedTime(cuts, seconds, inserts);
      return findPauses(words).filter(({ start, end }) => played(end) - played(start) > LONG_PAUSE)
        .map(({ start, end }): Finding => ({ category: "silence", startSeconds: start, endSeconds: end }));
    },
  },
  {
    id: "fillers",
    label: "filler words",
    async run(ctx, { words, cuts }) {
      if (!words) throw new Error("There is no transcript.");
      await pretendToListen(ctx);
      if (sessionStorage.getItem(FAIL_INSPECTION_KEY)) throw new Error("Internal error.");
      const deleted = deletedFromCuts(words, cuts);
      return findFillers(words).filter((i) => !deleted.has(i))
        .map((i): Finding => ({ category: "filler", startSeconds: words[i]!.start, endSeconds: words[i]!.end }));
    },
  },
];
