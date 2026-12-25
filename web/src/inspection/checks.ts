// What a scan looks for. A check looks for one kind of problem in the audio selected on the track page,
// with the edits made to it, and returns where it found it. The scan itself is in runner.ts.
import type { Cut, Insert, Word } from "../api/types";
import type { CheckContext, Finding } from "./runner";

/** What the track page hands a check: the audio, the words and the edits as they are when the scan starts. */
export interface CheckInput {
  /** A link to the selected audio that works now. The page's own may have expired: they last about 15 minutes. */
  audioUrl(): Promise<string>;
  /** Undefined without a transcript. A check that needs one must fail then: finding nothing would read as a pass. */
  words: readonly Word[] | undefined;
  cuts: readonly Cut[];
  inserts: readonly Insert[];
}

export interface EditorCheck {
  id: string;
  /** What it looks for, to end "Scan the audio for ...": "long pauses". */
  label: string;
  /** For a whole recording, go through `ctx.chunks` with eachChunk() so the page stays responsive. */
  run(ctx: CheckContext, input: CheckInput): Promise<Finding[]>;
}

/**
 * The checks of the real app. None yet: each detector is added here as it lands. Until there is one the
 * track page does not offer a scan, which would call every recording clean. Mock mode has stand-ins
 * (mock/mockChecks.ts).
 */
export const CHECKS: readonly EditorCheck[] = [];
