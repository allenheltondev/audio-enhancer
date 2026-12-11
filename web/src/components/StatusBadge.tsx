import type { TrackStatus } from "../api/types";

const LABELS: Record<TrackStatus, string> = {
  // The API keeps UPLOADING until enhancement starts, so it also means "uploaded, not enhanced".
  UPLOADING: "Not enhanced",
  ENHANCING: "Enhancing",
  ENHANCED: "Enhanced",
  FAILED: "Failed",
};

export function StatusBadge({ status, uploading }: { status: TrackStatus; uploading?: boolean }) {
  return (
    <span className={`badge badge-${status.toLowerCase()}`}>
      <span className="badge-dot" aria-hidden="true" />
      {uploading ? "Uploading" : LABELS[status]}
    </span>
  );
}
