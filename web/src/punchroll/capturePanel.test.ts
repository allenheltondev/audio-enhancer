import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseRoute } from "../router";
import { CaptureView } from "./CapturePanel";
import type { CaptureSnapshot } from "./micCapture";

const nothing = () => {};
const view = (snapshot: Partial<CaptureSnapshot>) => renderToStaticMarkup(createElement(CaptureView, {
  snapshot: { state: "idle", elapsedSeconds: 0, level: 0, ...snapshot },
  onStart: nothing, onStop: nothing, onDiscard: nothing, onRetry: nothing,
}));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<[^>]+>/g, ""));

describe("CaptureView", () => {
  it("offers the controls that apply to each state", () => {
    expect(buttons(view({}))).toEqual(["Record"]);
    expect(buttons(view({ state: "requesting" }))).toEqual(["Cancel"]);
    expect(buttons(view({ state: "recording" }))).toEqual(["Stop", "Discard"]);
    expect(buttons(view({ state: "stopping" }))).toEqual([]);
    expect(buttons(view({ state: "stopped" }))).toEqual(["Discard", "Retry"]);
    expect(buttons(view({ state: "error" }))).toEqual(["Discard", "Retry"]);
  });

  it("shows the recording indicator, elapsed time and input level", () => {
    const html = view({ state: "recording", elapsedSeconds: 65, level: 1 });
    expect(html).toContain("● Recording");
    expect(html).toContain("1:05");
    expect(html).toMatch(/<meter[^>]*value="1"/);
  });

  it("shows what went wrong", () => {
    const html = view({ state: "error", problem: { message: "No microphone was found." } });
    expect(html).toContain("No microphone was found.");
    expect(html).toContain("Not recording");
    const take = { blob: new Blob(["a"]), mimeType: "audio/webm", durationSeconds: 1 };
    expect(view({ state: "error", take })).toContain("Take cut short");
  });

  it("has its own route", () => {
    expect(parseRoute("#/punchroll")).toEqual({ name: "punchroll" });
  });
});
