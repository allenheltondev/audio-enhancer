import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CaptureControls, CaptureView } from "./CaptureControls";
import type { CaptureSnapshot } from "./micCapture";

const view = (capture: Partial<CaptureSnapshot>) => renderToStaticMarkup(createElement(CaptureView, {
  capture: { state: "idle", elapsedSeconds: 0, level: 0, ...capture },
  onStart() {}, onStop() {}, onDiscard() {}, onRetry() {},
}));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1]!.replace(/<svg.*?<\/svg>/g, "").replace(/<[^>]+>/g, "").trim());
const take = { blob: new Blob(["a"]), mimeType: "audio/webm", durationSeconds: 1 };

describe("CaptureView", () => {
  it("offers what each state can do", () => {
    expect(buttons(view({}))).toEqual(["Record take"]);
    expect(buttons(view({ state: "requesting" }))).toEqual(["Cancel"]);
    expect(buttons(view({ state: "recording" }))).toEqual(["Stop", "Discard"]);
    expect(buttons(view({ state: "stopped", take }))).toEqual(["Record again", "Discard"]);
    expect(buttons(view({ state: "error", problem: { message: "Blocked." } }))).toEqual(["Try again"]);
  });

  it("shows that it is recording, for how long, and how loud", () => {
    const html = view({ state: "recording", elapsedSeconds: 65, level: 1 });
    expect(html).toContain("punch-capture-live");
    expect(html).toContain("Recording");
    expect(html).toContain("1:05");
    expect(html).toContain('aria-valuenow="100"');
  });

  it("shows the problem", () => {
    expect(view({ state: "error", problem: { message: "The microphone was disconnected." } })).toContain("The microphone was disconnected.");
  });
});

describe("CaptureControls", () => {
  it("does not ask for the microphone by appearing", () => {
    const getUserMedia = vi.fn();
    const html = renderToStaticMarkup(createElement(CaptureControls, {
      deps: { getUserMedia, createRecorder: vi.fn(), isTypeSupported: () => true },
    }));
    expect(buttons(html)).toEqual(["Record take"]);
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
