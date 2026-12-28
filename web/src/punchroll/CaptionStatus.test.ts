import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CaptionStatus } from "./CaptionStatus";
import { syncReplacementCaptions, type CaptionReplacement } from "./captionSync";

const take = (id: string, start: number, rest: Partial<CaptionReplacement> = {}): CaptionReplacement =>
  ({ id, original: { start, end: start + 1 }, trim: { start: 0, end: 1 }, takeWords: [], status: "ready", ...rest });
const sync = (...replacements: CaptionReplacement[]) => syncReplacementCaptions([], replacements, { currentRevision: 2 });
const html = (...replacements: CaptionReplacement[]) => renderToStaticMarkup(createElement(CaptionStatus, { sync: sync(...replacements), retry: () => {} }));

describe("CaptionStatus", () => {
  it("shows nothing once the captions are ready", () => {
    expect(html(take("r1", 3))).toBe("");
  });
  it("shows what is being waited for, without a Retry", () => {
    for (const waiting of [html(take("r1", 63, { status: "pending" })), html(take("r1", 63, { revision: 1 }))]) {
      expect(waiting).toContain('role="status"');
      expect(waiting).toContain("replacement at 1:03");
      expect(waiting).not.toContain("<button");
    }
  });
  it("shows a failed take with the reason and a Retry, beside one still being transcribed", () => {
    const both = html(take("r1", 3, { status: "failed", error: "Failed to fetch" }), take("r2", 7, { status: "pending" }));
    expect(both).toMatch(/role="alert".*The replacement at 0:03 could not be transcribed \(Failed to fetch\).*<button[^>]*>Retry<\/button>/);
    expect(both).toMatch(/role="status".*The replacement at 0:07 is still being transcribed/);
    expect(both.match(/<button/g)).toHaveLength(1);
  });
  it("retries the take whose Retry is pressed", () => {
    const retry = vi.fn();
    const shown = CaptionStatus({ sync: sync(take("r1", 3, { status: "failed" }), take("r2", 7, { status: "failed" })), retry })!;
    const failed = (shown.props as { children: ReactElement<{ action: { onClick(): void } }>[] }).children;
    failed[1]!.props.action.onClick();
    expect(retry).toHaveBeenCalledExactlyOnceWith("r2");
  });
  it("offers no Retry for what transcribing again cannot fix", () => {
    const overlapping = html(take("r1", 3), take("r2", 3.5));
    expect(overlapping).toContain("overlap");
    expect(overlapping).not.toContain("<button");
  });
});
