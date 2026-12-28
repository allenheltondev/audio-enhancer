// What re-recorded passages mean for an export, as the editor says it before and after one. Pure, for exportCheck.test.ts.
import type { Cut, Insert } from "../api/types";
import { endingWithin, planReplacementRender, type Replacement } from "./renderPlan";

/**
 * Why the edits cannot be exported as they are, in words for the user, or undefined when they can. The worker plans
 * the export the same way and has the last word: only it can tell whether a take's audio is really there. Cuts and
 * pauses alone never stand in the way. `durationSeconds` is 0 while the recording's length is not known yet.
 */
export function exportProblem(cuts: readonly Cut[], inserts: readonly Insert[], replacements: readonly Replacement[] | undefined, durationSeconds: number): string | undefined {
  if (!replacements?.length) return undefined;
  const length = durationSeconds > 0 ? durationSeconds : Math.max(...replacements.map(({ original }) => original.end));
  const plan = planReplacementRender({
    durationSeconds: length, sampleRate: 48000, format: "wav", source: "raw", // the answer is the same for every format, source and rate
    cuts, inserts, replacements: replacements.map((replacement) => ({ ...replacement, original: endingWithin(replacement.original, length) })),
  });
  return plan.ok ? undefined : plan.message;
}

/** How many re-recorded passages an export's captions skip, because there is no transcript of their takes. */
export const uncaptioned = (replacements: readonly Replacement[] | undefined) => (replacements ?? []).filter(({ takeWords }) => !takeWords?.length).length;
