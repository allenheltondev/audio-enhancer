import type { Player, SourceKey } from "./usePlayer";
import { PauseIcon, PlayIcon } from "../components/icons";
import { formatTime } from "../transcript/timeline";

interface Props {
  player: Player;
  /** Which sources exist; a missing one is shown disabled with the reason. */
  available: Record<SourceKey, boolean>;
  enhancedHint: string;
}

export function PlayerBar({ player, available, enhancedHint }: Props) {
  const { time, duration, playing, source } = player;
  const disabled = !source;
  return (
    <div className="player-bar" role="region" aria-label="Player">
      <div className="player-inner">
        <button className="play-button" onClick={player.toggle} disabled={disabled} aria-label={playing ? "Pause" : "Play"}>
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <span className="time" aria-label="Current time">{formatTime(time)}</span>
        <input className="scrubber" type="range" min={0} max={duration || 0} step={0.01} value={Math.min(time, duration || 0)}
          disabled={disabled || !duration} aria-label="Seek"
          style={{ "--progress": `${duration ? (time / duration) * 100 : 0}%` } as React.CSSProperties}
          onChange={(e) => player.seek(Number(e.target.value))} />
        <span className="time muted" aria-label="Duration">{formatTime(duration)}</span>
        <div className="segmented" role="radiogroup" aria-label="Audio source">
          {(["original", "enhanced"] as const).map((key) => (
            <button key={key} role="radio" aria-checked={source === key} className={source === key ? "on" : ""}
              disabled={!available[key]} title={key === "enhanced" && !available.enhanced ? enhancedHint : undefined}
              onClick={() => player.setSource(key)}>
              {key === "original" ? "Original" : "Enhanced"}
            </button>
          ))}
        </div>
      </div>
      {player.error && <p className="player-error">{player.error}</p>}
    </div>
  );
}
