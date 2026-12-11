// The editing controls above the transcript: undo/redo, filler removal and the save indicator.
import { Button, Spinner } from "@readysetcloud/ui";
import { AlertIcon, CheckIcon, RedoIcon, ScissorsIcon, UndoIcon } from "../components/icons";
import type { SaveState } from "./useEdits";

interface Props {
  canUndo: boolean;
  canRedo: boolean;
  undo(): void;
  redo(): void;
  /** Filler words not deleted yet. */
  fillers: number;
  removeFillers(): void;
  /** A short confirmation of the last bulk action, if any. */
  notice?: string;
  saveState: SaveState;
  retrySave(): void;
}

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

export function EditBar({ canUndo, canRedo, undo, redo, fillers, removeFillers, notice, saveState, retrySave }: Props) {
  return (
    <div className="edit-bar" role="toolbar" aria-label="Edit transcript">
      <Button variant="ghost" size="sm" className="icon-button" onClick={undo} disabled={!canUndo} aria-label="Undo" title={`Undo (${mod}Z)`}><UndoIcon /></Button>
      <Button variant="ghost" size="sm" className="icon-button" onClick={redo} disabled={!canRedo} aria-label="Redo" title={`Redo (Shift+${mod}Z)`}><RedoIcon /></Button>
      <Button variant="ghost" size="sm" onClick={removeFillers} disabled={!fillers} title="Delete standalone um, uh, er, ah, hmm and mm">
        <ScissorsIcon /> {fillers ? `Remove ${fillers} filler word${fillers > 1 ? "s" : ""}` : "No filler words"}
      </Button>
      <span className="edit-status" role="status">
        {notice && <span className="edit-notice">{notice}</span>}
        {saveState === "saving" ? <><Spinner /> Saving…</>
          : saveState === "saved" ? <span className="edit-saved"><CheckIcon size={14} /> Saved</span>
          : saveState === "failed" ? (
            <span className="edit-failed"><AlertIcon size={14} /> Couldn't save.
              <Button variant="ghost" size="sm" onClick={retrySave}>Retry</Button></span>
          ) : !notice && <span className="edit-hint">Select words, then press Delete to cut them.</span>}
      </span>
    </div>
  );
}
