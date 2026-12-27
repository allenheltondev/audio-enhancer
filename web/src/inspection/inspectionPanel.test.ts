import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InspectionPanel, inspectionChip } from "./InspectionPanel";
import { InspectionRunner, MAX_FINDINGS_PER_CHECK, type Snapshot } from "./runner";
import type { Inspection } from "./useInspection";

const nothing = () => {};
const idle = new InspectionRunner({ checks: [] }).snapshot();
const done = (byCategory: Record<string, number>, partial = false): Partial<Snapshot> => ({
  state: "done", sourceId: "s", revision: "r1", progress: 1,
  summary: { total: Object.values(byCategory).reduce((sum, n) => sum + n, 0), byCategory, partial },
});
const noAudio = [{ label: "long silences", reason: "the audio could not be downloaded" }];

const card = (snapshot: Partial<Snapshot>, inspection: Partial<Inspection> = {}) => renderToStaticMarkup(createElement(InspectionPanel, {
  inspection: { snapshot: { ...idle, ...snapshot }, source: "original", ready: true, failures: [], scan: nothing, cancel: nothing, retry: nothing, ...inspection },
}));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => text(m[1]!));
const chip = (snapshot: Partial<Snapshot>) => inspectionChip({ ...idle, ...snapshot });

describe("the inspection card", () => {
  it("offers a scan of the selected audio, once it is loaded", () => {
    expect(text(card({}))).toContain("Check the original audio for long silences");
    expect(text(card({}, { source: "enhanced" }))).toContain("the enhanced audio");
    expect(buttons(card({}))).toEqual(["Scan"]);
    expect(card({})).not.toContain("disabled");
    expect(card({}, { ready: false })).toMatch(/<button[^>]*disabled[^>]*title="Waiting for the audio to load"/);
    expect(chip({})).toEqual({ tone: "idle", label: "Scan audio" });
  });

  it("shows progress and cancel while it scans", () => {
    const html = card({ state: "running", progress: 0.426 });
    expect(html).toMatch(/role="progressbar"[^>]*aria-valuenow="42"/);
    expect(html).toContain("scaleX(0.426)");
    expect(buttons(html)).toEqual(["Cancel"]);
    expect(chip({ state: "running", progress: 0.426 })).toEqual({ tone: "working", label: "Scanning 42%" });
  });

  it("sums up what it found by kind", () => {
    const html = card(done({ silence: 1200, "level-change": 1 }));
    expect(text(html)).toContain(`${(1201).toLocaleString()} issues found in the original audio`);
    expect(text(html)).toContain(`Long silence: ${(1200).toLocaleString()}`);
    expect(text(html)).toContain("level-change: 1"); // a kind without a name of its own yet
    expect(buttons(html)).toEqual(["Scan again"]);
    expect(chip(done({ silence: 1 }))).toEqual({ tone: "idle", label: "1 issue found" });
    expect(text(card(done({})))).toContain("No issues found");
    expect(chip(done({}))).toEqual({ tone: "done", label: "No issues found" });
  });

  it("says so when a check found more than is kept", () => {
    const found = (n: number) => text(card({ ...done({ silence: n }), results: { silence: Array.from({ length: n }, (_, i) => ({ category: "silence", startSeconds: 5 * i, endSeconds: 5 * i + 2 })) } }));
    expect(found(MAX_FINDINGS_PER_CHECK)).toContain("There may be more");
    expect(found(MAX_FINDINGS_PER_CHECK - 1)).not.toContain("There may be more");
  });

  it("explains a failed check, keeps the other results and offers to retry", () => {
    const partial = card({ ...done({ click: 2 }, true), failedChecks: ["silence"] }, { failures: noAudio });
    expect(text(partial)).toContain("2 issues found");
    expect(text(partial)).toContain("Couldn't check for long silences: the audio could not be downloaded.");
    expect(buttons(partial)).toEqual(["Retry"]);
    const nothingFound = card({ ...done({}, true), failedChecks: ["silence"] }, { failures: noAudio });
    expect(text(nothingFound)).not.toContain("No issues found"); // not everything was looked for
    expect(chip(done({}, true))).toEqual({ tone: "error", label: "Scan incomplete" });
    expect(buttons(card({ state: "error", failedChecks: ["silence"] }, { failures: noAudio }))).toEqual(["Retry"]);
    expect(chip({ state: "error" })).toEqual({ tone: "error", label: "Scan failed" });
  });

  it("says when a scan was canceled and when its results went out of date", () => {
    expect(text(card({ state: "cancelled" }))).toContain("Scan canceled.");
    expect(buttons(card({ state: "cancelled" }))).toEqual(["Scan again"]);
    expect(text(card({ stale: true }))).toContain("changed since the last scan");
    expect(buttons(card({ stale: true }))).toEqual(["Scan again"]);
    expect(chip({ stale: true })).toEqual({ tone: "idle", label: "Scan again" });
  });
});
