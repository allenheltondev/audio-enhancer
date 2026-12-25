// The inspection as the track page shows it: what each state says and offers, and that a result never
// stands in for other audio, words or edits than it was made from.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, Cut, Track, Word } from "../api/types";
import { mockChecks } from "../mock/mockChecks";
import sampleTranscript from "../mock/sample-transcript.json";
import type { SourceKey } from "../player/usePlayer";
import { cutsFromDeleted, findFillers } from "../transcript/cuts";
import type { EditorCheck } from "./checks";
import { InspectionPanel, inspectionChip } from "./InspectionPanel";
import { InspectionRunner, MAX_FINDINGS_PER_CHECK, type Finding } from "./runner";
import { freshAudioUrl, inspectionStatus } from "./useInspection";

const found = (category: string, count: number): Finding[] => Array.from({ length: count }, (_, i) => ({ category, startSeconds: i, endSeconds: i + 1 }));
const fails = async () => { throw new Error("no"); };
const checks: EditorCheck[] = [{ id: "clip", label: "clipping", run: fails }, { id: "level", label: "level changes", run: fails }];
const audio = { sourceId: "original", revision: "r1", durationSeconds: 60 };

/** A runner for those two checks, which do what they are given here. */
const runnerWith = (...runs: (() => Promise<Finding[]>)[]) => new InspectionRunner({ checks: checks.map(({ id }, i) => ({ id, run: runs[i]! })) });

/** What the page shows while this audio is selected, with the words and edits at this revision. */
function shown(runner: InspectionRunner, { source = "original" as SourceKey, revision = "r1", ready = true } = {}) {
  const snapshot = runner.snapshot();
  const inspection = { checks, snapshot, ready, status: inspectionStatus(snapshot, source, revision), scan() {}, cancel() {}, retry() {} };
  const html = renderToStaticMarkup(createElement(InspectionPanel, { inspection, source }));
  const button = /<button([^>]*)>(.*?)<\/button>/.exec(html)!;
  return {
    html, chip: inspectionChip(inspection), button: button[2], disabled: button[1]!.includes("disabled"),
    text: html.replace(/<button.*/, "").replace(/<\/(p|li|h2)>/g, " ").replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'").replace(/\s+/g, " ").trim(),
  };
}

describe("the inspection panel", () => {
  it("offers a scan, once there is audio to scan", () => {
    const runner = runnerWith(fails, fails);
    expect(shown(runner)).toMatchObject({
      text: "Inspection Scan the original audio, with your edits, for clipping and level changes.", button: "Scan", disabled: false,
      chip: { tone: "idle", label: "Not inspected" },
    });
    expect(shown(runner, { ready: false })).toMatchObject({ button: "Scan", disabled: true });
  });

  it("shows how far a scan is, and offers to cancel it", () => {
    const runner = new InspectionRunner({ checks: [{ id: "clip", run: (ctx) => { ctx.reportProgress(0.42); return new Promise(() => {}); } }] });
    void runner.start(audio);
    const running = shown(runner);
    expect(running).toMatchObject({ button: "Cancel", chip: { tone: "working", label: "Inspecting" } });
    expect(running.text).toContain("Scanning the original audio for clipping and level changes.");
    expect(running.html).toMatch(/role="progressbar"[^>]*aria-valuenow="42"/);
    runner.cancel();
    expect(shown(runner)).toMatchObject({ text: "Inspection Scan canceled.", button: "Scan again", chip: { label: "Inspection canceled" } });
  });

  it("sums up what was found, by kind", async () => {
    const runner = runnerWith(async () => found("clipping", 1), async () => found("level-change", 2));
    await runner.start(audio);
    expect(shown(runner)).toMatchObject({
      text: "Inspection 3 findings in the original audio, with your edits. Clipping 1 Level change 2", button: "Scan again", chip: { tone: "idle", label: "3 findings" },
    });
    const crowded = runnerWith(async () => found("clipping", MAX_FINDINGS_PER_CHECK + 1), async () => []);
    await crowded.start(audio);
    expect(shown(crowded).chip.label).toBe("1,000+ findings"); // only so many are kept
  });

  it("calls a recording clean only when every check looked", async () => {
    const clean = runnerWith(async () => [], async () => []);
    await clean.start(audio);
    expect(shown(clean)).toMatchObject({ button: "Scan again", chip: { tone: "done", label: "No problems found" } });
    expect(shown(clean).text).toContain("No problems found in the original audio, with your edits. It was checked for clipping and level changes.");

    const partial = runnerWith(async () => [], fails);
    await partial.start(audio);
    expect(shown(partial)).toMatchObject({
      text: "Inspection The checks that finished found nothing in the original audio. Couldn't check for level changes. Retry runs only what failed.",
      button: "Retry", chip: { tone: "error", label: "Inspection incomplete" },
    });

    const failed = runnerWith(fails, fails);
    await failed.start(audio);
    expect(shown(failed)).toMatchObject({
      text: "Inspection The scan failed. None of its checks could finish. Couldn't check for clipping or level changes.",
      button: "Retry", chip: { tone: "error", label: "Inspection failed" },
    });
  });

  it("keeps what the finished checks found when the scan is canceled", async () => {
    const runner = runnerWith(async () => found("clipping", 1), () => new Promise(() => {}));
    void runner.start(audio);
    await new Promise((resolve) => setTimeout(resolve));
    runner.cancel();
    expect(shown(runner)).toMatchObject({ text: "Inspection Scan canceled. 1 finding up to then. Clipping 1", button: "Scan again" });
  });

  it("does not show a result for edits it was not made with", async () => {
    const runner = runnerWith(async () => found("clipping", 1), async () => []);
    await runner.start(audio);
    const outdated = {
      text: "Inspection The words or edits changed since the last scan. Scan again to see what is left.", button: "Scan again", chip: { label: "Inspection out of date" },
    };
    expect(shown(runner, { revision: "r2" })).toMatchObject(outdated); // the page is a moment ahead of the runner
    runner.invalidate("r2");
    expect(shown(runner, { revision: "r2" })).toMatchObject(outdated);
  });

  it("does not show a result for the other audio, and has it back when its own is selected again", async () => {
    const runner = runnerWith(async () => found("clipping", 1), async () => []);
    const over = runner.start(audio);
    expect(shown(runner, { source: "enhanced" })).toMatchObject({
      text: "Inspection Scan the enhanced audio, with your edits, for clipping and level changes. This stops the scan of the original audio.",
      button: "Scan", chip: { label: "Not inspected" },
    });
    await over;
    expect(shown(runner, { source: "enhanced" })).toMatchObject({
      text: "Inspection Scan the enhanced audio, with your edits, for clipping and level changes.", chip: { label: "Not inspected" },
    });
    expect(shown(runner).chip.label).toBe("1 finding");
    await runner.start({ ...audio, sourceId: "enhanced" }); // only the latest scan is kept
    expect(shown(runner).chip.label).toBe("Not inspected");
  });
});

describe("what checks are given", () => {
  it("is a new link to the selected audio", async () => {
    let reads = 0;
    const api = { getTrack: async () => ({ rawUrl: `raw?${++reads}`, enhancedUrl: reads < 3 ? `enhanced?${reads}` : undefined }) as Track } as unknown as ApiClient;
    expect(await freshAudioUrl(api, "t1", "enhanced")).toBe("enhanced?1");
    expect(await freshAudioUrl(api, "t1", "original")).toBe("raw?2");
    await expect(freshAudioUrl(api, "t1", "enhanced")).rejects.toThrow(); // being enhanced again
  });

  describe("in mock mode", () => {
    beforeEach(() => { vi.stubGlobal("sessionStorage", { getItem: () => null }); });
    afterEach(() => { vi.unstubAllGlobals(); });
    const words = sampleTranscript.words as Word[];
    const scan = (cuts: Cut[], from: readonly Word[] | undefined = words) => {
      const input = { words: from, cuts, inserts: [], audioUrl: async () => "" };
      const runner = new InspectionRunner({ checks: mockChecks.map((check) => ({ id: check.id, run: (ctx) => check.run(ctx, input) })) });
      return runner.start({ ...audio, durationSeconds: 0 }); // no chunks, so nothing to wait for
    };

    it("is the words with the edits, so that what was cut is not found", async () => {
      expect((await scan([])).summary).toEqual({ total: 6, byCategory: { silence: 3, filler: 3 }, partial: false });
      const fillers = cutsFromDeleted(words, new Set(findFillers(words)));
      expect((await scan(fillers)).summary.byCategory).toEqual({ silence: 3 });
      expect((await scan([{ start: 0, end: 60 }])).summary.total).toBe(0);
    });

    it("is no words without a transcript, which is not a clean recording", async () => {
      const input = { words: undefined, cuts: [], inserts: [], audioUrl: async () => "" };
      const runner = new InspectionRunner({ checks: mockChecks.map((check) => ({ id: check.id, run: (ctx) => check.run(ctx, input) })) });
      expect(await runner.start(audio)).toMatchObject({ state: "error", failedChecks: ["pauses", "fillers"] });
    });
  });
});
