// The editing controls above the transcript: undo/redo, filler removal, shortening long pauses,
// off-script audio (when a post is linked) and the save indicator.
import { Button, Spinner } from "@readysetcloud/ui";
import { AlertIcon, CheckIcon, RedoIcon, ScissorsIcon, UndoIcon } from "../components/icons";
import { LONG_PAUSE, LONG_PAUSE_TARGET } from "./cuts";
import type { SaveState } from "./useEdits";

interface Props {
  canUndo: boolean;
  canRedo: boolean;
  undo(): void;
  redo(): void;
  /** Filler words not deleted yet. */
  fillers: number;
  removeFillers(): void;
  /** Pauses longer than LONG_PAUSE not shortened to LONG_PAUSE_TARGET yet. */
  longPauses: number;
  shortenPauses(): void;
  /** Off-script words not deleted yet, when a post is linked and checked (undefined otherwise). */
  offScript?: number;
  cutOffScript(): void;
  dismissOffScript(): void;
  /** A short confirmation of the last bulk action, if any. */
  notice?: string;
  saveState: SaveState;
  retrySave(): void;
}

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function EditBar({ canUndo, canRedo, undo, redo, fillers, removeFillers, longPauses, shortenPauses, offScript, cutOffScript, dismissOffScript,
  notice, saveState, retrySave }: Props) {
  return (
    <div className="edit-bar" role="toolbar" aria-label="Edit transcript">
      <Button variant="ghost" size="sm" className="icon-button" onClick={undo} disabled={!canUndo} aria-label="Undo" title={`Undo (${mod}Z)`}><UndoIcon /></Button>
      <Button variant="ghost" size="sm" className="icon-button" onClick={redo} disabled={!canRedo} aria-label="Redo" title={`Redo (Shift+${mod}Z)`}><RedoIcon /></Button>
      <Button variant="ghost" size="sm" onClick={removeFillers} disabled={!fillers} title="Delete standalone um, uh, er, ah, hmm and mm">
        <ScissorsIcon /> {fillers ? `Remove ${fillers} filler word${fillers > 1 ? "s" : ""}` : "No filler words"}
      </Button>
      <Button variant="ghost" size="sm" onClick={shortenPauses} disabled={!longPauses}
        title={`Trim every pause longer than ${LONG_PAUSE}s to ${LONG_PAUSE_TARGET}s`}>
        <PauseIcon /> {longPauses ? `Shorten ${plural(longPauses, "long pause")}` : "No long pauses"}
      </Button>
      {!!offScript && (
        <span className="offscript-tools" role="group" aria-label="Off-script audio">
          <span className="offscript-count" title="Words that are not in the linked blog post: ad-libs, false starts and earlier takes">
            {plural(offScript, "off-script word")}
          </span>
          <Button variant="ghost" size="sm" onClick={cutOffScript} title="Delete every highlighted off-script word">
            <ScissorsIcon /> Cut off-script audio
          </Button>
          <Button variant="ghost" size="sm" onClick={dismissOffScript} title="Hide the off-script highlights for this session">Dismiss</Button>
        </span>
      )}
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

function PauseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 12h3M17 12h3M9 8l3 4-3 4M15 8l-3 4 3 4" />
    </svg>
  );
}
