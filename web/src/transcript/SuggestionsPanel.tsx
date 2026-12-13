// The side panel of suggested edits: false starts, retakes, stumbles and asides found during
// proofreading, and stretches that are not in the linked post. Built for going down the list fast:
// arrow keys move, Enter cuts, S skips, P plays the spot, and each action moves on to the next one.
import { useEffect, useRef } from "react";
import { Button, Spinner } from "@readysetcloud/ui";
import type { Word } from "../api/types";
import { CheckIcon, ScissorsIcon } from "../components/icons";
import { LONG_PAUSE, LONG_PAUSE_TARGET } from "./cuts";
import { KIND_LABEL, isCut, quote, type SuggestedEdit } from "./suggestions";
import { formatTime } from "./timeline";

interface Props {
  words: readonly Word[];
  edits: readonly SuggestedEdit[];
  deleted: ReadonlySet<number>;
  /** Proofreading is still running, so suggestions are on their way. */
  working: boolean;
  /** Whether a proofreading run has finished for these words. */
  proofread: boolean;
  skippedCount: number;
  selected?: string;
  select(id: string): void;
  cut(edit: SuggestedEdit): void;
  restore(edit: SuggestedEdit): void;
  skip(edit: SuggestedEdit): void;
  cutAll(edits: readonly SuggestedEdit[]): void;
  unskipAll(): void;
  /** Plays from just before the suggestion, so the result of cutting (or not) can be heard. */
  play(edit: SuggestedEdit): void;
  /** Standalone filler words (um, uh) not deleted yet, and pauses not shortened yet. */
  fillers: number;
  removeFillers(): void;
  longPauses: number;
  shortenPauses(): void;
}

export function SuggestionsPanel({ words, edits, deleted, working, proofread, skippedCount, selected, select, cut, restore, skip, cutAll, unskipAll, play, fillers, removeFillers, longPauses, shortenPauses }: Props) {
  const list = useRef<HTMLOListElement>(null);
  const open = edits.filter((edit) => !isCut(edit, deleted));
  const index = edits.findIndex((edit) => edit.id === selected);

  // Keep the selected row in view inside the panel's own scroll area.
  useEffect(() => {
    if (!selected) return;
    list.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const focusRow = (id: string) => {
    select(id);
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }));
  };
  /** The next suggestion still open after position `from`, wrapping round; undefined when none is left. */
  const nextOpen = (from: number, except?: string) => {
    for (let k = 1; k <= edits.length; k++) {
      const edit = edits[(from + k) % edits.length]!;
      if (edit.id !== except && !isCut(edit, deleted)) return edit;
    }
    return undefined;
  };
  const act = (edit: SuggestedEdit, action: "cut" | "skip") => {
    const at = edits.indexOf(edit);
    // On to the next open one. With none left, a skipped row (which disappears) hands focus to a neighbour.
    const next = nextOpen(at, edit.id) ?? (action === "skip" ? edits[at + 1] ?? edits[at - 1] : undefined);
    if (action === "cut") cut(edit);
    else skip(edit);
    if (next) focusRow(next.id);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest("button")) return;
    const current = edits[index];
    const key = e.key.toLowerCase();
    if (key === "arrowdown" || key === "j") { const next = edits[Math.min(edits.length - 1, index + 1)]; if (next) focusRow(next.id); }
    else if (key === "arrowup" || key === "k") { const previous = edits[Math.max(0, index - 1)]; if (previous) focusRow(previous.id); }
    else if (!current) return;
    else if (key === "enter" || key === "c") { if (isCut(current, deleted)) restore(current); else act(current, "cut"); }
    else if (key === "s" || key === "x") act(current, "skip");
    else if (key === "p") play(current);
    else return;
    e.preventDefault();
  };

  return (
    <aside className="suggestions" aria-label="Suggested edits">
      <div className="suggestions-head">
        <h2 className="card-title">Suggested edits{open.length > 0 && <span className="suggestions-count">{open.length}</span>}</h2>
        {open.length > 1 && <Button variant="secondary" size="sm" onClick={() => cutAll(open)}><ScissorsIcon /> Cut all</Button>}
      </div>
      {(fillers > 0 || longPauses > 0) && (
        <div className="suggestions-cleanup" role="group" aria-label="Clean up">
          {fillers > 0 && (
            <Button variant="secondary" size="sm" onClick={removeFillers} title="Delete standalone um, uh, er, ah, hmm and mm">
              <ScissorsIcon /> Remove {fillers} filler word{fillers > 1 ? "s" : ""}
            </Button>
          )}
          {longPauses > 0 && (
            <Button variant="secondary" size="sm" onClick={shortenPauses} title={`Trim every pause longer than ${LONG_PAUSE}s to ${LONG_PAUSE_TARGET}s`}>
              Shorten {longPauses} long pause{longPauses > 1 ? "s" : ""}
            </Button>
          )}
        </div>
      )}
      {edits.length > 0 && <p className="suggestions-keys"><kbd>↑</kbd><kbd>↓</kbd> move · <kbd>Enter</kbd> cut · <kbd>S</kbd> skip · <kbd>P</kbd> play</p>}
      {working && <p className="suggestions-note" role="status"><Spinner /> Looking for false starts and retakes…</p>}
      {!working && edits.length === 0 && <p className="suggestions-note">{skippedCount ? "Nothing left to review." : proofread ? "No suggested cuts for this recording." : "Suggested cuts appear here after proofreading."}</p>}
      {!working && edits.length > 0 && open.length === 0 && <p className="suggestions-note suggestions-done"><CheckIcon size={14} /> All reviewed.</p>}
      <ol className="suggestions-list" ref={list} onKeyDown={onKeyDown}>
        {edits.map((edit) => {
          const done = isCut(edit, deleted);
          const current = edit.id === selected;
          return (
            <li key={edit.id} data-id={edit.id} tabIndex={current || (!selected && edit === edits[0]) ? 0 : -1}
              className={`suggestion suggestion-${edit.kind}${current ? " suggestion-current" : ""}${done ? " suggestion-cut" : ""}`}
              aria-current={current || undefined} onClick={() => select(edit.id)} onFocus={() => { if (!current) select(edit.id); }}>
              <div className="suggestion-top">
                <span className="suggestion-kind">{KIND_LABEL[edit.kind]}</span>
                <span className="suggestion-time">{formatTime(words[edit.first]!.start)}</span>
              </div>
              <p className="suggestion-quote">“{quote(words, edit)}”</p>
              {edit.reason && <p className="suggestion-reason">{edit.reason}</p>}
              <div className="suggestion-actions">
                <Button variant="ghost" size="sm" onClick={() => play(edit)} title="Play from just before (P)">Play</Button>
                {done ? <Button variant="ghost" size="sm" onClick={() => restore(edit)} title="Put these words back (Enter)">Restore</Button> : (
                  <>
                    <Button variant="ghost" size="sm" onClick={() => act(edit, "skip")} title="Keep the audio and hide this suggestion (S)">Skip</Button>
                    <Button size="sm" onClick={() => act(edit, "cut")} title="Cut these words (Enter)"><ScissorsIcon /> Cut</Button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {skippedCount > 0 && (
        <p className="suggestions-note">{skippedCount} skipped. <button type="button" className="suggestions-link" onClick={unskipAll}>Show again</button></p>
      )}
    </aside>
  );
}
