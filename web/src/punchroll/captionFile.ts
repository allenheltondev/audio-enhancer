// The caption file of a recording with replaced passages. It is written by the code that writes the
// export's captions (api/src/captions.ts, pure TypeScript), so cues break and wrap the same way.
import { buildSrt } from "../../../api/src/captions";
import type { CaptionSync } from "./captionSync";

/**
 * The captions as an .srt named after the recording, or undefined when there are none to write: while a take's words are
 * missing or out of date, so a stale file is never made, and when no words are left.
 */
export function captionFile({ captionsReady, words }: CaptionSync, filename: string): File | undefined {
  // Synced words are timed on the edited audio already: there are no cuts or pauses left to apply.
  const srt = captionsReady ? buildSrt(words, []) : "";
  return srt ? new File([srt], `${filename.replace(/\.[^.]*$/, "")}.srt`, { type: "application/x-subrip" }) : undefined;
}
