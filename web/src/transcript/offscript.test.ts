// The mock's narrated track: the API's off-script detection, run on the sample and its post as mock
// mode does, flags the false start and the ad-lib and nothing else; any other post flags nothing.
import { describe, expect, it } from "vitest";
import { findOffScript } from "../../../api/src/offscript";
import { markdownToScript } from "../../../api/src/script";
import { mockProofread, withTranscribeMistakes } from "../mock/mockProofread";
import { POST_MARKDOWN, SAMPLE_POST } from "../mock/mockServices";
import sampleTranscript from "../mock/sample-transcript.json";
import type { Word } from "../api/types";

const raw = withTranscribeMistakes(sampleTranscript.words as Word[]);
const text = (words: readonly Word[], indices: number[]) => indices.map((i) => words[i]!.text).join(" ");

describe("off-script words in the mock sample", () => {
  it("are the false start and the ad-lib, after proofreading with the post", () => {
    const words = mockProofread(raw, { withScript: true });
    expect(text(words, findOffScript(words, markdownToScript(POST_MARKDOWN[SAMPLE_POST]!)))).toBe(
      "The trick is not, Hold on, let me check my levels real quick.");
  });
  it("are the same on Transcribe's words: its misheard words are not flagged", () => {
    expect(text(raw, findOffScript(raw, markdownToScript(POST_MARKDOWN[SAMPLE_POST]!)))).toBe(
      "The trek is not, Hold on, let me check my levels real quick.");
  });
  it("are none for a post the sample does not narrate", () => {
    expect(findOffScript(raw, markdownToScript(POST_MARKDOWN["post-cost-traps"]!))).toEqual([]);
  });
});
