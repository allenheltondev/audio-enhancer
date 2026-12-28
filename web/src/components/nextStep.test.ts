import { describe, expect, it } from "vitest";
import type { Track } from "../api/types";
import { nextStep } from "./nextStep";

const base: Track = {
  trackId: "t1", filename: "post.wav", status: "ENHANCED", createdAt: "2026-01-01T00:00:00Z", contentType: "audio/wav",
  rawUrl: "https://example.test/raw", transcriptStatus: "READY", cuts: [], inserts: [], proofreadStatus: "DONE", corrections: 0,
  transcriptRevision: 1, bookedEnabled: true, publishEnabled: true, publishName: "my-post.mp3",
  post: { contentId: "c1", title: "My post", url: null },
};
const step = (track: Partial<Track> = {}, openSuggestions = 0, outdated = false) => nextStep({ track: { ...base, ...track }, openSuggestions, outdated });

describe("nextStep", () => {
  it("reports a failure before anything else", () => {
    expect(step({ status: "FAILED" }, 3)).toMatchObject({ tone: "error", action: { target: "sound" } });
    expect(step({ transcriptStatus: "FAILED" })).toMatchObject({ tone: "error", action: { target: "transcript" } });
    expect(step({ proofreadStatus: "FAILED" }, 2)).toMatchObject({ tone: "error", action: { target: "transcript" } });
    expect(step({ publication: { status: "FAILED", name: "my-post.mp3" } })).toMatchObject({ tone: "error", action: { target: "export" } });
  });

  it("asks for a re-recorded passage that cannot be exported to be fixed first", () => {
    const problem = (track: Partial<Track> = {}) => nextStep({ track: { ...base, ...track }, openSuggestions: 2, outdated: false, exportProblem: "The passage re-recorded at 0:03.0 has no take." });
    expect(problem()).toEqual({ tone: "error", text: "A re-recorded passage cannot be exported as it is.", action: { label: "Details", target: "export" } });
    expect(problem({ status: "FAILED" })).toMatchObject({ text: "Enhancement failed." });
  });

  it("waits for the transcript and for proofreading", () => {
    expect(step({ transcriptStatus: "TRANSCRIBING" }).tone).toBe("working");
    expect(step({ proofreadStatus: "RUNNING" }, 0).tone).toBe("working");
  });

  it("asks for the suggested edits to be reviewed before publishing", () => {
    expect(step({}, 3)).toEqual({ tone: "todo", text: "3 suggested edits to review.", action: { label: "Review", target: "review" } });
    expect(step({}, 1).text).toBe("1 suggested edit to review.");
    expect(step({}, 0)).toMatchObject({ text: "Ready to publish.", action: { target: "publish" } });
  });

  it("holds publishing while enhancement runs", () => {
    expect(step({ status: "ENHANCING" })).toMatchObject({ tone: "working" });
    expect(step({ status: "ENHANCING" }).action).toBeUndefined();
  });

  it("asks for a post when there is none to name the file", () => {
    expect(step({ post: undefined, publishName: undefined })).toMatchObject({ action: { target: "post" } });
    expect(step({ post: undefined, publishName: undefined, bookedEnabled: false })).toMatchObject({ action: { target: "export" } });
  });

  it("follows a publication from pending to published to out of date", () => {
    expect(step({ publication: { status: "PENDING", name: "my-post.mp3" } }).tone).toBe("working");
    expect(step({ publication: { status: "DONE", name: "my-post.mp3" } })).toMatchObject({ tone: "done", text: "Published as my-post.mp3." });
    expect(step({ publication: { status: "DONE", name: "my-post.mp3" } }, 0, true)).toMatchObject({ tone: "todo", action: { label: "Publish again", target: "publish" } });
  });

  it("ends at an export where publishing is off", () => {
    expect(step({ publishEnabled: false })).toMatchObject({ text: "Ready to export." });
    const exported = { status: "READY" as const, format: "mp3" as const, source: "enhanced" as const, startedAt: "", cutsDigest: "x" };
    expect(step({ publishEnabled: false, export: exported })).toMatchObject({ tone: "done", text: "Exported." });
    expect(step({ publishEnabled: false, export: exported }, 0, true)).toMatchObject({ text: "Ready to export." });
  });
});
