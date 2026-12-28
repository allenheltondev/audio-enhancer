// What exporting the edits as they are now would give, asked of the plan the export worker renders. The worker
// has the last word, since it has the files; this says it before the wait, while the edits are still on screen.
import type { Cut, ExportFormat, ExportSource, Insert, Replacement } from "../api/types";
import { fitRange, planReplacementRender, type RenderPlan, type RenderRefusal } from "./renderPlan";

/** The worker plans at the file's own rate, which the browser does not know. It makes no difference to what is asked here. */
const SAMPLE_RATE = 48_000;

export interface ExportPlanInput {
  /** The recording's length as the player reports it, 0 until it does. */
  duration: number;
  format: ExportFormat;
  source: ExportSource;
  cuts: readonly Cut[];
  inserts: readonly Insert[];
  replacements: readonly Replacement[];
}

/** The plan, or why there cannot be one. Undefined when there is nothing to ask: no takes are used, or the length is not known yet. */
export function planExport({ duration, replacements, ...input }: ExportPlanInput): RenderPlan | RenderRefusal | undefined {
  if (!replacements.length || !(duration > 0)) return undefined;
  return planReplacementRender({
    ...input, durationSeconds: duration, sampleRate: SAMPLE_RATE,
    replacements: replacements.map((replacement) => {
      // An export of the enhanced recording plays the takes' enhanced audio; without it there is nothing to play.
      const takeDurationSeconds = input.source === "enhanced" && !replacement.takeEnhanced ? undefined : replacement.takeDurationSeconds;
      return {
        ...replacement, takeDurationSeconds, original: fitRange(replacement.original, duration),
        trim: fitRange(replacement.trim, takeDurationSeconds ?? 0),
      };
    }),
  });
}
