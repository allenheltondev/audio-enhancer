// The editing controls above the transcript: undo/redo and the save indicator. Bulk clean-ups and
// suggested cuts live in the side panel.
import { Button, Spinner } from "@readysetcloud/ui";
import { AlertIcon, CheckIcon, RedoIcon, UndoIcon } from "../components/icons";
import type { SaveState } from "./useEdits";

interface Props {
  canUndo: boolean;
  canRedo: boolean;
  undo(): void;
  redo(): void;
  /** A short confirmation of the last bulk action, if any. */
  notice?: string;
  saveState: SaveState;
  retrySave(): void;
  /** Shown at the end of the bar, which stays in view while the transcript scrolls. */
  actions?: React.ReactNode;
}

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

export function EditBar({ canUndo, canRedo, undo, redo, notice, saveState, retrySave, actions }: Props) {
  return (
    <div className="edit-bar" role="toolbar" aria-label="Edit transcript">
      <Button variant="ghost" size="sm" className="icon-button" onClick={undo} disabled={!canUndo} aria-label="Undo" title={`Undo (${mod}Z)`}><UndoIcon /></Button>
      <Button variant="ghost" size="sm" className="icon-button" onClick={redo} disabled={!canRedo} aria-label="Redo" title={`Redo (Shift+${mod}Z)`}><RedoIcon /></Button>
      <span className="edit-status" role="status">
        {notice && <span className="edit-notice">{notice}</span>}
        {saveState === "saving" ? <><Spinner /> Saving…</>
          : saveState === "saved" ? <span className="edit-saved"><CheckIcon size={14} /> Saved</span>
          : saveState === "failed" ? (
            <span className="edit-failed"><AlertIcon size={14} /> Couldn't save.
              <Button variant="ghost" size="sm" onClick={retrySave}>Retry</Button></span>
          ) : !notice && <span className="edit-hint">Click a word or select several, then press Delete to cut.</span>}
      </span>
      {actions}
    </div>
  );
}
