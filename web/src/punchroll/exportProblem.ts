// Whether an export would go through, asked before it is started. The worker refuses an edit whose takes cannot play or
// whose replaced passages meet a cut; the same plan says so here, where it can still be put right.
import type { Cut, ExportFormat, ExportSource, Insert, Track } from "../api/types";
import { planReplacementRender, withTakeLengths } from "./renderPlan";

export interface ExportCheck {
  cuts: readonly Cut[];
  inserts: readonly Insert[];
  /** Length of the recording, or 0 while it is not known. */
  duration: number;
  format: ExportFormat;
  source: ExportSource;
}

/** Why the edits can't be exported from this audio, or undefined if they can (or it can't be told yet). */
export function exportProblem(track: Pick<Track, "replacements" | "takes">, { cuts, inserts, duration, format, source }: ExportCheck): string | undefined {
  if (!track.replacements?.length || !(duration > 0)) return undefined;
  const replacements = withTakeLengths(track.replacements, duration, ({ takeId }) => {
    const take = track.takes?.find((t) => t.takeId === takeId);
    if (!take || (source === "enhanced" && !take.enhanced)) return undefined;
    return take.duration ?? Infinity; // not known here: the worker measures it
  });
  // Any sample rate will do: it decides where the frames fall, not whether the edits fit together.
  const plan = planReplacementRender({ durationSeconds: duration, sampleRate: 48000, format, source, cuts, inserts, replacements });
  return plan.ok ? undefined : plan.message;
}
