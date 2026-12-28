// What the export panel says about takes: whether an export still has the ones selected, and why one cannot be made.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Replacement, Track, TrackExport } from "../api/types";
import { editsDigest } from "../transcript/cuts";

vi.stubGlobal("location", { hostname: "localhost" }); // PostLink, which the panel's imports reach, reads it when it loads
const { ExportPanel } = await import("./ExportPanel");

const retake: Replacement = { id: "r1", takeId: "k1", takeDurationSeconds: 5, takeEnhanced: true, original: { start: 60, end: 62 }, trim: { start: 0.5, end: 4 } };
const exported = (change: Partial<TrackExport> = {}): TrackExport => ({
  status: "READY", format: "mp3", source: "enhanced", startedAt: "2026-01-01T00:00:00Z", cutsDigest: editsDigest([], [], [retake]),
  audioUrl: "https://example.test/a.mp3", ...change,
});

/** The panel's text, and its Export button. */
function panel({ replacements = [retake], ...track }: Partial<Track> = {}, duration = 90) {
  const html = renderToStaticMarkup(createElement(ExportPanel, {
    track: { trackId: "t1", filename: "post.wav", status: "ENHANCED", createdAt: "2026-01-01T00:00:00Z", contentType: "audio/wav", transcriptStatus: "READY",
      cuts: [], inserts: [], proofreadStatus: "DONE", corrections: 0, transcriptRevision: 1, ...track },
    cuts: [], inserts: [], replacements, duration, saveState: "idle", pending: false, start() {}, publish() {}, publishPending: false,
  }));
  const button = /<button[^>]*class="btn[^"]*"[^>]*>.*?<\/button>/.exec(html)![0];
  return { text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), disabled: /\sdisabled/.test(button) };
}

describe("export panel", () => {
  it("says an export includes the takes, and how long that makes it", () => {
    const { text, disabled } = panel();
    expect(text).toContain("Includes 1 re-recorded part; the file comes to 1:31.");
    expect(text).toContain("The captions leave out what is said in it.");
    expect(disabled).toBe(false);
    const two = panel({ transcriptStatus: "NONE", replacements: [retake, { ...retake, id: "r2", original: { start: 70, end: 71 } }] });
    expect(two.text).toContain("Includes 2 re-recorded parts; the file comes to 1:34.");
    expect(two.text).not.toContain("captions leave out");
  });

  it("is as it was for a recording without any", () => {
    expect(panel({ replacements: [] }).text).not.toContain("re-recorded");
    expect(panel({ replacements: [], export: exported({ cutsDigest: editsDigest([], []) }) }).text).not.toContain("have changed since");
  });

  it("calls an export out of date once another take is selected, or it plays differently", () => {
    expect(panel({ export: exported() }).text).not.toContain("have changed since");
    for (const change of [
      { takeId: "k2" }, { trim: { start: 0.6, end: 4 } }, { original: { start: 60, end: 61.9 } }, { gainDb: 1 }, { fadeInSeconds: 0.05 }, { fadeOutSeconds: 0.05 },
    ]) {
      expect(panel({ export: exported(), replacements: [{ ...retake, ...change }] }).text, JSON.stringify(change)).toContain("Your edits have changed since");
    }
    expect(panel({ export: exported(), replacements: [] }).text, "removed").toContain("Your edits have changed since");
  });

  it("says why an export cannot be made, and does not start one", () => {
    const { text, disabled } = panel({ replacements: [{ ...retake, takeEnhanced: false }] });
    expect(text).toContain("The take for 1:00.0 to 1:02.0 has no enhanced audio that can be played.");
    expect(text).not.toContain("the file comes to");
    expect(disabled).toBe(true);
    // Before the player knows the recording's length there is nothing to go by, and the worker still checks.
    expect(panel({ replacements: [{ ...retake, takeEnhanced: false }] }, 0).disabled).toBe(false);
  });

  it("gives the worker's reason when an export failed over a take, and the usual advice when it just failed", () => {
    const reason = "The take for 1:00.0 to 1:02.0 is missing or cannot be played. Choose another take, or record that part again.";
    expect(panel({ export: exported({ status: "FAILED", error: reason }) }).text).toContain(`The export failed. ${reason}`);
    expect(panel({ export: exported({ status: "FAILED" }) }).text).toContain("The export failed. Trying again often works.");
  });
});
