import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CaptureSnapshot } from "./micCapture";
import { MicCaptureView } from "./MicCapturePanel";

const none = () => {};
const render = (snapshot: Partial<CaptureSnapshot>) => renderToStaticMarkup(createElement(MicCaptureView, {
  snapshot: { state: "idle", elapsedSeconds: 0, level: 0, ...snapshot },
  onRecord: none, onStop: none, onDiscard: none, onRetry: none,
}));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<svg.*?<\/svg>|<[^>]+>/g, "").trim());
const take = { blob: new Blob(["x"]), mimeType: "audio/mp4", durationSeconds: 1 };

describe("MicCaptureView", () => {
  it("offers the controls that fit each state", () => {
    expect(buttons(render({}))).toEqual(["Record"]);
    expect(buttons(render({ state: "requesting" }))).toEqual(["Cancel"]);
    expect(buttons(render({ state: "recording" }))).toEqual(["Stop", "Discard"]);
    expect(buttons(render({ state: "stopping" }))).toEqual([]);
    expect(buttons(render({ state: "stopped", take }))).toEqual(["Discard", "Retry"]);
    expect(buttons(render({ state: "error", problem: { message: "no" } }))).toEqual(["Retry"]);
    expect(buttons(render({ state: "error", problem: { message: "lost" }, take }))).toEqual(["Discard", "Retry"]);
  });

  it("shows the recording indicator, elapsed time, level and problem", () => {
    const html = render({ state: "recording", elapsedSeconds: 65, level: 1 });
    expect(html).toContain("console-state-recording");
    expect(html).toContain("1:05");
    expect(html).toContain('aria-valuenow="100"');
    expect(render({ state: "error", problem: { message: "Plug one in." } })).toContain("Plug one in.");
  });
});
