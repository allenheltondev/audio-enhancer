import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button } from "@readysetcloud/ui";
import { describe, expect, it } from "vitest";
import { CaptionStatus } from "./CaptionStatus";
import { syncReplacementCaptions, type Replacement } from "./captionSync";

const replacement = (id: string, start: number, rest: Partial<Replacement> = {}): Replacement =>
  ({ id, original: { start, end: start + 1 }, trim: { start: 0, end: 1 }, takeWords: [], status: "ready", ...rest });
const captions = (...replacements: Replacement[]) => syncReplacementCaptions([], replacements, { currentRevision: 2 });
const html = (...replacements: Replacement[]) => renderToStaticMarkup(createElement(CaptionStatus, { captions: captions(...replacements), retry: () => {} }));

/** The Retry buttons of the view, which has no state and so can be called for its elements. */
function buttons(node: ReactNode): ReactElement<{ onClick(): void }>[] {
  return Children.toArray(node).flatMap((child) => !isValidElement<{ children?: ReactNode; onClick(): void }>(child) ? []
    : child.type === Button ? [child] : buttons(child.props.children));
}

describe("CaptionStatus", () => {
  it("shows nothing once the captions are ready", () => {
    expect(html(replacement("a", 1))).toBe("");
  });

  it("shows takes being transcribed, without a retry", () => {
    const shown = html(replacement("a", 61, { status: "pending" }));
    expect(shown).toContain("Transcribing the take at 1:01.");
    expect(shown).toContain('role="status"');
    expect(shown).not.toContain("<button");
  });

  it("offers a retry for each take that failed or is out of date, also while another is being transcribed", () => {
    const retried: string[] = [];
    const view = CaptionStatus({ retry: (id) => retried.push(id), captions: captions(
      replacement("waiting", 1, { status: "pending" }), replacement("failed", 3, { status: "failed" }), replacement("late", 5, { revision: 1 })) });
    const retries = buttons(view);
    expect(retries).toHaveLength(2);
    for (const button of retries) button.props.onClick();
    expect(retried).toEqual(["failed", "late"]);
  });

  it("asks for a change, not a retry, when passages overlap", () => {
    const shown = html(replacement("a", 1), replacement("b", 1.5));
    expect(shown).toContain('role="alert"');
    expect(shown).toContain("Change or remove one of them.");
    expect(shown).not.toContain("<button");
  });
});
