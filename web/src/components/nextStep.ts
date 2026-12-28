// The one line under the status chips that says where a recording is and what to do next.
// The first rule that applies wins, in the order a narration is finished: fix what failed, wait for
// the transcript, review the suggested edits, link the post, publish.
import type { Track } from "../api/types";

export type NextTarget = "review" | "publish" | "sound" | "transcript" | "post" | "export";

export interface NextStep {
  tone: "working" | "todo" | "done" | "error";
  text: string;
  action?: { label: string; target: NextTarget };
}

export interface NextStepInput {
  track: Track;
  /** Suggested edits still open: not cut and not skipped. */
  openSuggestions: number;
  /** Whether the edits differ from the ones the publication (or, without publishing, the export) was made from. */
  outdated: boolean;
  /** Why the edits cannot be exported as they are (see exportProblem). */
  exportProblem?: string;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function nextStep({ track, openSuggestions, outdated, exportProblem }: NextStepInput): NextStep {
  if (track.status === "UPLOADING") return { tone: "error", text: "The upload did not finish.", action: { label: "Details", target: "sound" } };
  if (track.transcriptStatus === "FAILED") return { tone: "error", text: "Transcription failed.", action: { label: "Details", target: "transcript" } };
  if (track.status === "FAILED") return { tone: "error", text: "Enhancement failed.", action: { label: "Details", target: "sound" } };
  if (track.publication?.status === "FAILED") return { tone: "error", text: "Publishing failed.", action: { label: "Details", target: "export" } };
  if (track.export?.status === "FAILED") return { tone: "error", text: "The export failed.", action: { label: "Details", target: "export" } };
  if (exportProblem) return { tone: "error", text: "A re-recorded passage cannot be exported as it is.", action: { label: "Details", target: "export" } };
  if (track.transcriptStatus === "TRANSCRIBING") return { tone: "working", text: "Transcribing. The transcript shows up here when it is ready." };
  if (track.transcriptStatus !== "READY") return { tone: "todo", text: "This recording has no transcript yet.", action: { label: "Transcribe", target: "transcript" } };
  if (track.proofreadStatus === "RUNNING") return { tone: "working", text: "Proofreading. You can start editing; suggested edits arrive when it finishes." };
  if (track.proofreadStatus === "FAILED") return { tone: "error", text: "Proofreading failed.", action: { label: "Details", target: "transcript" } };
  if (openSuggestions > 0) {
    return { tone: "todo", text: `${plural(openSuggestions, "suggested edit")} to review.`, action: { label: "Review", target: "review" } };
  }
  if (track.publication?.status === "PENDING") return { tone: "working", text: "Publishing." };
  if (track.status === "ENHANCING") return { tone: "working", text: "Edits are done. Enhancement is still running, then this is ready to publish." };
  if (!track.publishEnabled) {
    const exported = track.export?.status === "READY" && !outdated;
    return exported ? { tone: "done", text: "Exported.", action: { label: "Download", target: "export" } }
      : { tone: "todo", text: "Ready to export.", action: { label: "Export", target: "export" } };
  }
  if (!track.post || !track.publishName) {
    return track.bookedEnabled
      ? { tone: "todo", text: "Link the blog post this narrates so it can be published.", action: { label: "Link a post", target: "post" } }
      : { tone: "todo", text: "Ready to export.", action: { label: "Export", target: "export" } };
  }
  if (track.publication?.status === "DONE") {
    return outdated ? { tone: "todo", text: "Edited since it was published.", action: { label: "Publish again", target: "publish" } }
      : { tone: "done", text: `Published as ${track.publication.name}.`, action: { label: "Get the link", target: "export" } };
  }
  return { tone: "todo", text: "Ready to publish.", action: { label: "Publish", target: "publish" } };
}
