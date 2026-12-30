import { useEffect, useRef, useState } from "react";
import { CollapsiblePanel } from "./CollapsiblePanel";

export type TimedLyric = { start: number; end: number; text: string };

export const formatTimestamp = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00.000";
  const milliseconds = Math.round(seconds * 1000);
  const minutes = Math.floor(milliseconds / 60000);
  const remainder = milliseconds % 60000;
  return `${String(minutes).padStart(2, "0")}:${String(Math.floor(remainder / 1000)).padStart(2, "0")}.${String(remainder % 1000).padStart(3, "0")}`;
};

export function activeLyricIndex(lines: TimedLyric[], time: number) {
  return lines.findIndex(line => line.start <= time && time < line.end);
}

export function LyricsPanel({ lines, time, playing, songKey, emptyMessage, onSeek, expanded = true, onToggle = () => {} }: {
  lines: TimedLyric[]; time: number; playing: boolean; songKey: string;
  emptyMessage: string; onSeek: (seconds: number) => void; expanded?: boolean; onToggle?: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [following, setFollowing] = useState(true);
  const active = activeLyricIndex(lines, time);

  const resume = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setFollowing(true);
  };
  const manual = () => {
    setFollowing(false);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(resume, 5000);
  };
  useEffect(() => {
    resume();
    return () => { if (timer.current !== null) clearTimeout(timer.current); };
  }, [songKey]);

  useEffect(() => {
    if (!expanded || !following || active < 0 || !scroller.current) return;
    const container = scroller.current;
    const row = container.children[active] as HTMLElement | undefined;
    if (!row) return;
    const top = row.offsetTop - container.clientHeight / 2 + row.offsetHeight / 2;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo?.({ top, behavior: playing && !reduceMotion ? "smooth" : "instant" });
  }, [active, following, playing, songKey, expanded]);

  return (
    <CollapsiblePanel title="Lyrics" expanded={expanded} onToggle={onToggle} className="lyrics-panel"
      actions={!following && <button className="btn-icon" onClick={resume}>Follow playback</button>}>
      <div className="lyrics-container" ref={scroller} tabIndex={0} aria-label="Timed lyrics"
        onWheel={manual} onTouchStart={manual}
        onKeyDown={event => {
          if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) manual();
        }}>
        {lines.length ? lines.map((line, index) => (
          <button type="button" className={`lyric-line ${index === active ? "active" : ""}`}
            key={`${line.start}-${index}`} aria-current={index === active ? "true" : undefined}
            onClick={() => { resume(); onSeek(line.start); }}>
            <time className="lyric-timestamp">{formatTimestamp(line.start)}</time>
            <span>{line.text}</span>
          </button>
        )) : <p className="empty-panel">{emptyMessage}</p>}
      </div>
    </CollapsiblePanel>
  );
}
