import { Button, SegmentedControl } from "@readysetcloud/ui";
import type { Player, SourceKey } from "./usePlayer";
import { PauseIcon, PlayIcon } from "../components/icons";
import type { Cut } from "../api/types";
import { editedDuration } from "../transcript/cuts";
import { formatTime } from "../transcript/timeline";

interface Props {
  player: Player;
  /** Removed ranges: marked on the scrubber, and the duration shows what is left. */
  cuts: readonly Cut[];
  /** Which sources exist; a missing one is shown disabled with the reason. */
  available: Record<SourceKey, boolean>;
  enhancedHint: string;
}

export function PlayerBar({ player, cuts, available, enhancedHint }: Props) {
  const { time, duration, playing, source } = player;
  const disabled = !source;
  const edited = duration && cuts.length ? editedDuration(cuts, duration) : undefined;
  return (
    <div className="player-bar" role="region" aria-label="Player">
      <div className="player-inner">
        <Button className="play-button" onClick={player.toggle} disabled={disabled} aria-label={playing ? "Pause" : "Play"}>
          {playing ? <PauseIcon /> : <PlayIcon />}
        </Button>
        <span className="time" aria-label="Current time">{formatTime(time)}</span>
        <div className="scrubber-wrap">
          <input className="scrubber" type="range" min={0} max={duration || 0} step={0.01} value={Math.min(time, duration || 0)}
            disabled={disabled || !duration} aria-label="Seek"
            style={{ "--progress": `${duration ? (time / duration) * 100 : 0}%` } as React.CSSProperties}
            onChange={(e) => player.seek(Number(e.target.value))} />
          {duration > 0 && cuts.map((cut) => (
            <span key={cut.start} className="scrubber-cut" aria-hidden="true" style={{
              left: `${(Math.min(cut.start, duration) / duration) * 100}%`,
              width: `${((Math.min(cut.end, duration) - Math.min(cut.start, duration)) / duration) * 100}%`,
            }} />
          ))}
        </div>
        {edited === undefined ? (
          <span className="time muted" aria-label="Duration">{formatTime(duration)}</span>
        ) : (
          <span className="time muted edited-duration" aria-label={`Duration ${formatTime(duration)}, ${formatTime(edited)} after edits`}
            title="Length before and after your edits">
            {formatTime(duration)} <span aria-hidden="true">→</span> <strong>{formatTime(edited)}</strong>
          </span>
        )}
        <SegmentedControl aria-label="Audio source" value={source ?? "original"} onChange={player.setSource}
          title={available.enhanced ? undefined : enhancedHint}
          options={[
            { value: "original", label: "Original", disabled: !available.original },
            { value: "enhanced", label: "Enhanced", disabled: !available.enhanced },
          ]} />
      </div>
      {player.error && <p className="player-error" role="alert">{player.error}</p>}
    </div>
  );
}
