import React from "react";
import { PitchShift, getContext, start as toneStart } from "tone";
import { SpeedInsights } from "@vercel/speed-insights/react";
import "./index.css";
import { supabase } from "./lib/supabaseClient";
import { LoginForm } from "./components/LoginForm";
import { RegisterForm } from "./components/RegisterForm";
import { Landing } from "./Landing";
import { OptionalStemSelection } from "./components/OptionalStemSelection";
import { useAuthStore } from "./store/authStore";
import { WORKSPACE_PREVIEW, STRICT_LINK_PREVIEW, CATALOG_SAMPLE_URL, runCatalogPreview,
  runWorkspacePreview, readPreviewStatus, selectPreviewStems, type PreviewStem, type PreviewStatus, type WorkspaceMode } from "./lib/workspacePreview";
import { useLibrary } from "./lib/useLibrary";
import { pollJob, type JobStatus } from "./lib/pollJob";
import { applyLiveStemGain, calculateStemGain } from "./mixerGain";
import {
  buildSavedProjectState,
  buildStructureRequest,
  isValidDuration,
  loadAudioMetadata,
  selectProjectAudioSource,
  type AnalysisSource,
  type SongProject,
} from "./projectLoading";

type LyricSegment = { start: number; end: number; text: string };
type ChordEntry = { time: number; chord: string };
type Section = { label: string; start: number; end: number };

type AnalysisResult = {
  bpm?: number | null;
  bpmSource?: AnalysisSource;
  key?: string | null;
  keySource?: AnalysisSource;
  chords?: ChordEntry[];
  chordsSource?: AnalysisSource;
  time_signature?: number | null;
  timeSigSource?: AnalysisSource;
  lyrics?: LyricSegment[];
  lyricsSource?: AnalysisSource;
  stems_path?: string; // Legacy field, new extracted_stems will be used
  extracted_stems?: Record<string, string>;
  duration_seconds?: number;
  title?: string;
  artist?: string;
  error?: string;
  status?: string;
  message?: string;
  original_path?: string; // Path on the Python engine server for subsequent separation
};

type StructureResult = {
  sections?: Section[];
  error?: string;
  sectionsSource?: AnalysisSource;
};

type EditableSection = {
  id: string;
  label: string;
  start: string;
  end: string;
};

const formatTime = (sec: number) => {
  if (!Number.isFinite(sec) || sec < 0) return "00:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
};

const parseTimeInput = (value: string) => {
  const match = value.trim().match(/^(\d+):([0-5]\d)$/);
  if (!match) return null;
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  return minutes * 60 + seconds;
};

const toEditableSections = (sections: Section[]) =>
  sections.map((sec, idx) => ({
    id: `${sec.label}-${sec.start}-${sec.end}-${idx}`,
    label: sec.label,
    start: formatTime(sec.start),
    end: formatTime(sec.end),
  }));

const validateStructureEdits = (sections: EditableSection[]) => {
  const parsed = sections.map((sec, idx) => {
    const start = parseTimeInput(sec.start);
    const end = parseTimeInput(sec.end);
    return {
      idx,
      label: sec.label.trim() || `Section ${idx + 1}`,
      start,
      end,
    };
  });

  for (const sec of parsed) {
    if (sec.start === null || sec.end === null) {
      return { error: `Invalid time for "${sec.label}". Use MM:SS.` };
    }
    if (sec.start < 0 || sec.end <= sec.start) {
      return {
        error: `Section "${sec.label}" must have a valid start/end time.`,
      };
    }
  }

  const sorted = [...parsed].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  for (let i = 1; i < sorted.length; i++) {
    if ((sorted[i].start ?? 0) < (sorted[i - 1].end ?? 0)) {
      return {
        error: `Sections overlap (${sorted[i - 1].label} / ${sorted[i].label}).`,
      };
    }
  }

  return {
    sections: parsed.map((sec) => ({
      label: sec.label,
      start: sec.start ?? 0,
      end: sec.end ?? 0,
    })),
  };
};

type SongStructurePanelProps = {
  structure: StructureResult | null;
  isStructureLoading: boolean;
  onJumpToTime: (time: number) => void;
  onSaveSections: (sections: Section[]) => Promise<void>;
  isFolded: boolean;
  onToggleFold: () => void;
};

function SongStructurePanel({
  structure,
  isStructureLoading,
  onJumpToTime,
  onSaveSections,
  isFolded,
  onToggleFold,
}: SongStructurePanelProps) {
  const [isEditing, setIsEditing] = React.useState(false);
  const [draftSections, setDraftSections] = React.useState<EditableSection[]>(
    [],
  );
  const [editError, setEditError] = React.useState<string | null>(null);
  const [isSaving, setIsSaving] = React.useState(false);

  React.useEffect(() => {
    if (!isEditing) {
      setDraftSections(toEditableSections(structure?.sections ?? []));
    }
  }, [structure, isEditing]);

  const toggleEdit = () => {
    if (isEditing) {
      handleSave();
    } else {
      setIsEditing(true);
      setEditError(null);
      setDraftSections(toEditableSections(structure?.sections ?? []));
    }
  };

  const updateDraft = (index: number, patch: Partial<EditableSection>) => {
    setDraftSections((prev) =>
      prev.map((sec, idx) => (idx === index ? { ...sec, ...patch } : sec)),
    );
  };

  const handleDelete = (index: number) => {
    setDraftSections((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleAddSection = () => {
    setDraftSections((prev) => {
      const lastEnd =
        prev.length > 0 ? (parseTimeInput(prev[prev.length - 1].end) ?? 0) : 0;
      const start = lastEnd;
      const end = lastEnd + 10;
      return [
        ...prev,
        {
          id: `new-${Date.now()}-${prev.length}`,
          label: `Section ${prev.length + 1}`,
          start: formatTime(start),
          end: formatTime(end),
        },
      ];
    });
  };

  const handleSave = async () => {
    setEditError(null);
    const validation = validateStructureEdits(draftSections);
    if (!validation.sections) {
      setEditError(validation.error ?? "Invalid structure data.");
      return;
    }
    setIsSaving(true);
    try {
      await onSaveSections(validation.sections);
      setIsEditing(false);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="glass-panel" style={{ flex: 1 }}>
      <div className="panel-header">
        <div className="flex items-center gap-2">
          <span className="section-title" style={{ margin: 0 }}>
            SONG STRUCTURE
          </span>
          {renderSourceBadge(structure?.sectionsSource)}
        </div>
        <div className="flex items-center gap-1">
          {isEditing && (
            <button
              className="btn-primary"
              style={{ padding: "4px 10px", fontSize: "10px" }}
              onClick={handleSave}
              disabled={isSaving}
            >
              {isSaving ? "Saving…" : "Save"}
            </button>
          )}
          <button
            className="toggle-btn"
            data-active={isEditing ? "true" : "false"}
            onClick={toggleEdit}
            style={{ padding: "4px 10px", fontSize: "10px" }}
          >
            {isEditing ? "Done" : "Edit"}
          </button>
          <button
            className="btn-fold"
            onClick={onToggleFold}
            title={isFolded ? "Collapse panel" : "Expand panel"}
          >
            {isFolded ? "▼" : "▲"}
          </button>
        </div>
      </div>
      <div
        className={`panel-content-collapsible ${isFolded ? "is-folded" : ""}`}
        style={{ flex: 1, display: "flex", flexDirection: "column" }}
      >
        <div style={{ overflowY: "auto", flex: 1, paddingRight: "5px" }}>
          {isStructureLoading ? (
            // Skeleton rows while structure is being fetched
            <div className="structure-skeleton">
              {["60%", "45%", "70%", "50%", "65%", "40%"].map((w, i) => (
                <div key={i} className="structure-skeleton-row">
                  <div className="skeleton-bar" style={{ width: w }} />
                  <div className="skeleton-bar" style={{ width: "28px" }} />
                </div>
              ))}
            </div>
          ) : isEditing ? (
            <>
              {draftSections.length === 0 ? (
                <div
                  style={{
                    fontSize: "12px",
                    color: "#777",
                    textAlign: "center",
                    marginTop: "16px",
                  }}
                >
                  No sections yet
                </div>
              ) : (
                draftSections.map((sec, idx) => (
                  <div
                    key={sec.id}
                    className="glass-panel-inner mb-1 flex flex-col gap-1"
                  >
                    <div className="flex items-center gap-1 justify-between">
                      <input
                        className="input-dark"
                        style={{ fontSize: "12px", padding: "6px 8px" }}
                        value={sec.label}
                        onChange={(e) =>
                          updateDraft(idx, { label: e.target.value })
                        }
                        aria-label={`Section ${idx + 1} name`}
                      />
                      <button
                        className="btn-icon"
                        style={{ fontSize: "14px", color: "#ff4444" }}
                        onClick={() => handleDelete(idx)}
                        aria-label={`Delete section ${idx + 1}`}
                      >
                        🗑
                      </button>
                    </div>
                    <div className="flex items-center gap-1">
                      <input
                        className="input-dark"
                        style={{
                          width: "72px",
                          fontSize: "11px",
                          padding: "6px",
                        }}
                        value={sec.start}
                        onChange={(e) =>
                          updateDraft(idx, { start: e.target.value })
                        }
                        placeholder="MM:SS"
                        aria-label={`Section ${idx + 1} start time`}
                      />
                      <span style={{ fontSize: "10px", color: "#777" }}>
                        to
                      </span>
                      <input
                        className="input-dark"
                        style={{
                          width: "72px",
                          fontSize: "11px",
                          padding: "6px",
                        }}
                        value={sec.end}
                        onChange={(e) =>
                          updateDraft(idx, { end: e.target.value })
                        }
                        placeholder="MM:SS"
                        aria-label={`Section ${idx + 1} end time`}
                      />
                    </div>
                  </div>
                ))
              )}
              <button
                className="btn-primary mt-2"
                style={{ width: "100%" }}
                onClick={handleAddSection}
              >
                + Add Section
              </button>
              {editError && (
                <div
                  style={{
                    color: "#ff6666",
                    fontSize: "11px",
                    marginTop: "6px",
                    textAlign: "center",
                  }}
                >
                  ⚠️ {editError}
                </div>
              )}
            </>
          ) : structure?.sections ? (
            structure.sections.map((sec: Section, idx: number) => (
              <div
                key={idx}
                className="glass-panel-inner mb-1 flex justify-between items-center cursor-pointer hover:border-cyan"
                onClick={() => onJumpToTime(parseFloat(String(sec.start)))}
              >
                <span
                  style={{
                    color: "white",
                    fontWeight: "bold",
                    fontSize: "12px",
                  }}
                >
                  {sec.label}
                </span>
                <span style={{ color: "var(--neon-cyan)", fontSize: "10px" }}>
                  {formatTime(sec.start)}
                </span>
              </div>
            ))
          ) : (
            <div
              style={{
                fontSize: "12px",
                color: "#555",
                textAlign: "center",
                marginTop: "20px",
              }}
            >
              No structure data
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const API_URL =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV
    ? "http://localhost:5082"
    : "https://aimusicworkstation-api-e5eyc7b2bgemh5en.swedencentral-01.azurewebsites.net");

export const getActiveLyricIndex = (
  lyrics: LyricSegment[],
  current: number,
) => {
  let activeIdx = lyrics.findIndex(
    (l) => l.start <= current && l.end >= current,
  );
  if (
    activeIdx === -1 &&
    lyrics.length > 0 &&
    current > lyrics[lyrics.length - 1].end
  ) {
    activeIdx = lyrics.length - 1;
  }
  return activeIdx;
};

export const onImportSuccess = (refreshLibrary: () => void) => {
  refreshLibrary();
};

const renderSourceBadge = (source?: AnalysisSource) => {
  if (!source) return null;
  const isSpotify = source === "spotify";
  return (
    <span
      className={`source-badge ${
        isSpotify ? "source-badge--spotify" : "source-badge--analysis"
      }`}
    >
      {isSpotify ? "Spotify" : "AI"}
    </span>
  );
};

// ─── Transpose utilities ────────────────────────────────────────────────────
const ENHARMONIC_MAP: Record<string, string> = {
  Db: "C#",
  Eb: "D#",
  Gb: "F#",
  Ab: "G#",
  Bb: "A#",
  Cb: "B",
  Fb: "E",
  "E#": "F",
  "B#": "C",
};
const TRANSPOSE_SCALE = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B",
];
function transposeNote(note: string, semitones: number): string {
  if (semitones === 0) return note;
  const n = ENHARMONIC_MAP[note] ?? note;
  const idx = TRANSPOSE_SCALE.indexOf(n);
  if (idx === -1) return note;
  return TRANSPOSE_SCALE[(((idx + semitones) % 12) + 12) % 12];
}
function transposeChord(chord: string, semitones: number): string {
  const { root, quality } = parseChord(chord);
  const transposedRoot = transposeNote(root, semitones);
  return simplifyChord(transposedRoot + quality);
}

/**
 * Simplifies complex chord names (maj7, sus2, sus4, 7, etc.) into basic Major/Minor forms.
 */
function simplifyChord(chord: string): string {
  const { root, quality } = parseChord(chord);
  const q = quality.toLowerCase();

  // Handle minor chords
  if (q.startsWith("m") && !q.startsWith("maj")) {
    return root + "m";
  }
  // Handle diminished
  if (q.includes("dim") || q.includes("°")) {
    return root + "dim";
  }
  // Handle augmented
  if (q.includes("aug") || q === "+") {
    return root + "aug";
  }
  // Everything else (maj, maj7, 7, sus2, sus4, etc.) -> simple major triad
  return root;
}
function transposeKey(key: string, semitones: number): string {
  if (!key || semitones === 0) return key;
  const m = key.match(/^([A-G][#b]?)(.*)?$/);
  if (!m) return key;
  return transposeNote(m[1], semitones) + (m[2] ?? "");
}
// ────────────────────────────────────────────────────────────────────────────

// ─── Scale utilities ───────────────────────────────────────────────────────
const MAJOR_SCALE_INTERVALS = [0, 2, 4, 5, 7, 9, 11];
const MINOR_SCALE_INTERVALS = [0, 2, 3, 5, 7, 8, 10];

/**
 * Returns the 7 note names for a given root + scale type, shifted by semitoneOffset.
 * semitoneOffset is applied to the root so the scale tracks transpose.
 */
function getScale(
  root: string,
  type: "major" | "minor",
  semitoneOffset: number,
): string[] {
  const intervals =
    type === "major" ? MAJOR_SCALE_INTERVALS : MINOR_SCALE_INTERVALS;
  const normalised = ENHARMONIC_MAP[root] ?? root;
  const rootIdx = TRANSPOSE_SCALE.indexOf(normalised);
  if (rootIdx === -1) return [];
  const shiftedRoot = (((rootIdx + semitoneOffset) % 12) + 12) % 12;
  return intervals.map((iv) => TRANSPOSE_SCALE[(shiftedRoot + iv) % 12]);
}

/** Parse a key string like "Am", "F# minor", "C major", "Bb" etc. */
function parseKey(key: string): { root: string; type: "major" | "minor" } {
  if (!key) return { root: "C", type: "major" };
  const m = key.match(/^([A-G][#b]?)(.*)/);
  if (!m) return { root: "C", type: "major" };
  const root = m[1];
  const rest = m[2].toLowerCase().trim();
  // "m", "min", "minor", or starts with "m " → minor  (exclude "maj"/"major")
  const isMinor =
    (rest === "m" ||
      rest === "min" ||
      rest.startsWith("minor") ||
      rest.startsWith("m ")) &&
    !rest.startsWith("maj");
  return { root, type: isMinor ? "minor" : "major" };
}

/** Returns the TRANSPOSE_SCALE note names that make up a chord (triad/7th). */
function getChordNotes(chord: string): string[] {
  const { root, quality } = parseChord(chord);
  const normalised = ENHARMONIC_MAP[root] ?? root;
  const rootIdx = TRANSPOSE_SCALE.indexOf(normalised);
  if (rootIdx === -1) return [];
  const q = quality.toLowerCase();
  let intervals: number[];
  if (q === "" || q === "maj") {
    intervals = [0, 4, 7];
  } else if (q === "m" || q === "min") {
    intervals = [0, 3, 7];
  } else if (q === "7") {
    intervals = [0, 4, 7, 10];
  } else if (q === "maj7") {
    intervals = [0, 4, 7, 11];
  } else if (q === "m7" || q === "min7") {
    intervals = [0, 3, 7, 10];
  } else if (q === "dim" || q === "°") {
    intervals = [0, 3, 6];
  } else if (q === "aug" || q === "+") {
    intervals = [0, 4, 8];
  } else if (q === "sus2") {
    intervals = [0, 2, 7];
  } else if (q === "sus4") {
    intervals = [0, 5, 7];
  } else {
    intervals = [0, 4, 7]; // unknown → treat as major triad
  }
  return intervals.map((iv) => TRANSPOSE_SCALE[(rootIdx + iv) % 12]);
}
// ────────────────────────────────────────────────────────────────────────────

function parseChord(chord: string): { root: string; quality: string } {
  const match = chord.match(/^([A-G](?:#|b)?)(.*)?$/);
  if (!match) return { root: chord, quality: "" };
  return { root: match[1], quality: match[2] || "" };
}
// Web Audio Context for Metronome beep
const audioCtx = new (
  window.AudioContext || (window as any).webkitAudioContext
)();
const playClick = () => {
  if (audioCtx.state === "suspended") audioCtx.resume();
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.frequency.value = 1000;
  gain.gain.setValueAtTime(1, audioCtx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.1);
  osc.start();
  osc.stop(audioCtx.currentTime + 0.1);
};

/**
 * Schedules a single metronome click at an exact Web Audio clock time.
 * Accent beat (beat 1 of each measure) uses a higher pitch (1200 Hz).
 * All other beats use 880 Hz. Duration is 50 ms.
 */
const scheduleMetroClick = (startTime: number, isAccent: boolean) => {
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.frequency.value = isAccent ? 1200 : 880;
  gain.gain.setValueAtTime(isAccent ? 0.8 : 0.5, startTime);
  gain.gain.exponentialRampToValueAtTime(0.001, startTime + 0.05);
  osc.start(startTime);
  osc.stop(startTime + 0.05);
};

// ── WAV encoder ──────────────────────────────────────────────────────────
// Converts a rendered AudioBuffer into a 16-bit PCM WAV ArrayBuffer.
function encodeWav(buffer: AudioBuffer): ArrayBuffer {
  const numChannels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const numFrames = buffer.length;
  const bytesPerSample = 2; // 16-bit
  const dataLength = numFrames * numChannels * bytesPerSample;
  const wavBuf = new ArrayBuffer(44 + dataLength);
  const view = new DataView(wavBuf);

  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++)
      view.setUint8(offset + i, s.charCodeAt(i));
  };

  str(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  str(8, "WAVE");
  str(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
  view.setUint16(32, numChannels * bytesPerSample, true);
  view.setUint16(34, 16, true);
  str(36, "data");
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const sample = Math.max(-1, Math.min(1, buffer.getChannelData(ch)[i]));
      view.setInt16(
        offset,
        sample < 0 ? sample * 0x8000 : sample * 0x7fff,
        true,
      );
      offset += 2;
    }
  }
  return wavBuf;
}
// ─────────────────────────────────────────────────────────────────────────

export const __testHooks = {
  refreshLibrary: () => {},
  setStructure: (_structure: StructureResult | null) => {},
  setDuration: (_duration: number) => {},
  setDurationReady: (_ready: boolean) => {},
  setResult: (_result: AnalysisResult | null) => {},
  getCurrentTime: () => 0,
};

const { useState, useRef, useEffect } = React;

const VolumeInput = ({
  value,
  onChange,
}: {
  value: number;
  onChange: (val: number) => void;
}) => {
  const [inputValue, setInputValue] = React.useState(value.toString());

  React.useEffect(() => {
    setInputValue(Math.max(1, value).toString());
  }, [value]);

  const handleBlurOrEnter = () => {
    const trimmed = inputValue.trim();
    if (!/^\d+$/.test(trimmed)) {
      setInputValue(value.toString());
      return;
    }
    const num = parseInt(trimmed, 10);
    const clamped = Math.max(1, Math.min(100, num));
    onChange(clamped);
    setInputValue(clamped.toString());
  };

  return (
    <div
      className="flex items-center"
      style={{ fontSize: "10px", color: "#ccc", minWidth: "35px" }}
    >
      <input
        type="text"
        value={inputValue}
        onChange={(e) => setInputValue(e.target.value)}
        onBlur={handleBlurOrEnter}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            handleBlurOrEnter();
            (e.target as HTMLInputElement).blur();
          }
        }}
        style={{
          width: "22px",
          background: "transparent",
          border: "none",
          borderBottom: "1px solid #555",
          color: "inherit",
          fontSize: "inherit",
          textAlign: "right",
          padding: "0 2px",
          outline: "none",
        }}
      />
      <span style={{ marginLeft: "1px", opacity: 0.8 }}>%</span>
    </div>
  );
};

export default function App() {
  const { session, initialized, initialize, signOut } = useAuthStore();
  const [authMode, setAuthMode] = useState<"landing" | "login" | "register">(
    "landing",
  );
  const [path, setPath] = useState(window.location.pathname);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    (async () => {
      cleanup = await initialize();
    })();
    return () => cleanup?.();
  }, [initialize]);

  useEffect(() => {
    const onPopState = () => setPath(window.location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = React.useCallback((to: string) => {
    if (window.location.pathname !== to) {
      window.history.pushState({}, "", to);
      setPath(to);
    }
  }, []);

  useEffect(() => {
    if (!initialized) return;
    if (!session && path !== "/landing") {
      navigate("/landing");
      return;
    }
    if (session && (path === "/landing" || path === "/")) {
      navigate("/app");
    }
  }, [initialized, navigate, path, session]);

  const authFetch = React.useCallback(
    async (url: string, options: RequestInit = {}) => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;
      const headers = {
        ...options.headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
      return window.fetch(url, { ...options, headers });
    },
    [],
  );

  const [activeTab, setActiveTab] = useState<"chord" | "scale">("chord");

  // Audio playback states
  const [isPlaying, setIsPlaying] = useState(false);
  const [isCountingIn, setIsCountingIn] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [durationReady, setDurationReady] = useState(false);

  const [metronomeEnabled, setMetronomeEnabled] = useState(false);
  const [countInEnabled, setCountInEnabled] = useState(false);
  const [repeatEnabled, setRepeatEnabled] = useState(false);
  const [transposeEnabled, setTransposeEnabled] = useState(false);
  const [transposeSteps, setTransposeSteps] = useState(0);
  const [masterVol, setMasterVol] = useState(100);

  // Mixer states
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const [mutes, setMutes] = useState<Record<string, boolean>>({});
  const [solos, setSolos] = useState<Record<string, boolean>>({});

  // Panel toggles
  const [showLyrics, setShowLyrics] = useState(true);
  const [showStructure, setShowStructure] = useState(true);
  const [showLibrary, setShowLibrary] = useState(true);
  const [showStemMixer, setShowStemMixer] = useState(true);

  // API Integration States
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [structure, setStructure] = useState<StructureResult | null>(null);
  const [loading, setLoading] = useState(false);
  // Tracks the async structure fetch independently so the Song Structure panel
  // can show a skeleton and the global "ready" state waits for it.
  const [isStructureLoading, setIsStructureLoading] = useState(false);
  const activeStructureJob = React.useRef<string | null>(null);
  const structurePollRef = React.useRef<ReturnType<typeof setInterval> | null>(null);
  
  // Lyrics polling states
  const [isLyricsLoading, setIsLyricsLoading] = useState(false);
  const [lyricsError, setLyricsError] = useState<string | null>(null);
  const activeLyricsJob = React.useRef<string | null>(null);
  const lyricsPollRef = React.useRef<ReturnType<typeof setInterval> | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [nowPlaying, setNowPlaying] = useState<{
    title: string;
    artist: string;
  } | null>(null);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [importProgress, setImportProgress] = useState<{
    stage: string;
    progress: number;
  } | null>(null);

  // Stem separation states
  const [showSeparateStemsModal, setShowSeparateStemsModal] = useState(false);
  const [selectedStems, setSelectedStems] = useState<string[]>([]);
  const [isSeparatingStems, setIsSeparatingStems] = useState(false);
  const [separateStemsProgress, setSeparateStemsProgress] = useState(0);

  const accountId = session?.user.id;
  const { projects, groups, projectsLoaded, projectError, groupError, pending: libraryPending, fetchLibrary } =
    useLibrary(initialized && !WORKSPACE_PREVIEW ? accountId : undefined, authFetch, API_URL);
  const [pickedStems, setPickedStems] = useState<PreviewStem[]>([]);
  const [savedStems, setSavedStems] = useState<PreviewStem[]>([]);
  const [selectingStems, setSelectingStems] = useState(false);
  const [previewMode, setPreviewMode] = useState<WorkspaceMode>("quick");
  const [previewJob, setPreviewJob] = useState<{id: string; owner: string} | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showNewGroupInput, setShowNewGroupInput] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const importRef = useRef<AbortController | null>(null);
  const localUploadRef = useRef<AbortController | null>(null);
  const localAudioUrlRef = useRef<string | null>(null);
  const resumableImport = useRef<{ id: string; accountId: string } | null>(null);
  const [canResumeImport, setCanResumeImport] = useState(false);
  const projectLoadTokenRef = useRef(0);
  const projectLoadAbortRef = useRef<AbortController | null>(null);

  const createGroup = async (name: string) => {
    try {
      const resp = await authFetch(`${API_URL}/api/groups`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (resp.ok) {
        setNewGroupName("");
        setShowNewGroupInput(false);
        fetchLibrary();
      }
    } catch (e) {
      console.error("Failed to create group", e);
    }
  };

  const deleteGroupEntity = async (id: string) => {
    if (
      !confirm(
        "Are you sure you want to delete this group? Songs will be ungrouped.",
      )
    )
      return;
    try {
      const resp = await authFetch(`${API_URL}/api/groups/${id}`, {
        method: "DELETE",
      });
      if (resp.ok) fetchLibrary();
    } catch (e) {
      console.error("Failed to delete group", e);
    }
  };

  const moveSongToGroup = async (songId: string, groupId: string | null) => {
    try {
      const resp = await authFetch(
        `${API_URL}/api/library/projects/${songId}/group`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ groupId }),
        },
      );
      if (resp.ok) fetchLibrary();
    } catch (e) {
      console.error("Failed to move song to group", e);
    }
  };

  useEffect(() => {
    return () => {
      importRef.current?.abort();
      importRef.current = null;
      localUploadRef.current?.abort();
      if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
      localAudioUrlRef.current = null;
      resumableImport.current = null;
      projectLoadAbortRef.current?.abort();
    };
  }, [accountId]);

  useEffect(() => {
    return () => {
      if (structurePollRef.current) clearInterval(structurePollRef.current);
      if (lyricsPollRef.current) clearInterval(lyricsPollRef.current);
    };
  }, []);

  const refreshLibrary = () => {
    fetchLibrary();
  };

  const fetchStructureAsync = async (payload: any) => {
    setIsStructureLoading(true);
    if (structurePollRef.current) {
      clearInterval(structurePollRef.current);
      structurePollRef.current = null;
    }

    try {
      const startResp = await authFetch(`${API_URL}/api/analysis/start-structure-job`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const startData = await startResp.json();
      if (!startResp.ok || startData.status === "error") {
        setIsStructureLoading(false);
        return;
      }

      const jobId: string = startData.job_id;
      activeStructureJob.current = jobId;
      let attempts = 0;
      const maxAttempts = 60; // 2 mins at 2s interval

      structurePollRef.current = setInterval(async () => {
        try {
          attempts++;
          const statusResp = await authFetch(`${API_URL}/api/import/status/${jobId}`);
          const statusData = await statusResp.json();

          if (statusData.status === "done" && statusData.result) {
            if (structurePollRef.current) {
              clearInterval(structurePollRef.current);
              structurePollRef.current = null;
            }
            if (activeStructureJob.current === jobId) {
              setIsStructureLoading(false);
              if (!statusData.result.error) {
                setStructure(statusData.result);
              }
            }
          } else if (statusData.status === "error") {
            if (structurePollRef.current) clearInterval(structurePollRef.current);
            if (activeStructureJob.current === jobId) {
              setIsStructureLoading(false);
            }
          } else if (attempts >= maxAttempts) {
            if (structurePollRef.current) clearInterval(structurePollRef.current);
            if (activeStructureJob.current === jobId) {
              setIsStructureLoading(false);
            }
          }
        } catch (e) {
          console.error("Structure poll error", e);
        }
      }, 2000);
    } catch {
      setIsStructureLoading(false);
    }
  };

  const fetchLyricsAsync = async (
    originalPath: string,
    projectId: string | null,
  ) => {
    if (!originalPath) return;
    setIsLyricsLoading(true);
    setLyricsError(null);
    if (lyricsPollRef.current) {
      clearInterval(lyricsPollRef.current);
      lyricsPollRef.current = null;
    }

    try {
      const startResp = await authFetch(`${API_URL}/api/import/start-lyrics-job`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filePath: originalPath }),
      });
      const startData = await startResp.json();
      if (!startResp.ok || startData.status === "error") {
        setLyricsError(startData.message || "Failed to start lyrics job");
        setIsLyricsLoading(false);
        return;
      }

      const jobId: string = startData.job_id;
      activeLyricsJob.current = jobId;
      let attempts = 0;
      const maxAttempts = 60; // 2 mins at 2s interval

      lyricsPollRef.current = setInterval(async () => {
        try {
          attempts++;
          const statusResp = await authFetch(`${API_URL}/api/import/status/${jobId}`);
          const statusData = await statusResp.json();

          if (statusData.status === "done" && statusData.result?.lyrics) {
            if (lyricsPollRef.current) {
              clearInterval(lyricsPollRef.current);
              lyricsPollRef.current = null;
            }
            if (activeLyricsJob.current === jobId) {
              setIsLyricsLoading(false);
              const lyrics = statusData.result.lyrics;
              setResult((prev) => (prev ? { ...prev, lyrics } : null));

              if (projectId) {
                try {
                  await authFetch(`${API_URL}/api/songs/${projectId}/lyrics`, {
                    method: "PATCH",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ lyrics }),
                  });
                } catch (e) {
                  console.error("Failed to sync lyrics to server", e);
                }
              }
            }
          } else if (statusData.status === "error") {
            if (lyricsPollRef.current) clearInterval(lyricsPollRef.current);
            if (activeLyricsJob.current === jobId) {
              setIsLyricsLoading(false);
              setLyricsError(statusData.error || "Failed to transcribe lyrics");
            }
          } else if (attempts >= maxAttempts) {
            if (lyricsPollRef.current) clearInterval(lyricsPollRef.current);
            if (activeLyricsJob.current === jobId) {
              setIsLyricsLoading(false);
              setLyricsError("Lyrics transcription timed out");
            }
          }
        } catch (e) {
          console.error("Lyrics poll error", e);
        }
      }, 2000);
    } catch {
      setIsLyricsLoading(false);
      setLyricsError("Failed to initiate lyrics job");
    }
  };

  __testHooks.refreshLibrary = refreshLibrary;

  const deleteProject = async (id: string) => {
    try {
      await authFetch(
        `${API_URL}/api/library/projects/${id}?deleteFiles=true`,
        {
          method: "DELETE",
        },
      );
      refreshLibrary();
    } catch (e) {
      console.error("Failed to delete project", e);
    }
  };

  const editProject = async (project: SongProject) => {
    const title = window.prompt("Update title", project.title)?.trim();
    if (!title) return;
    const artist = window.prompt("Update artist", project.artist)?.trim();
    if (!artist) return;

    const updatedProject = { title, artist };

    try {
      const resp = await authFetch(
        `${API_URL}/api/library/projects/${project.id}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(updatedProject),
        },
      );
      if (!resp.ok) {
        console.error("Failed to update project", await resp.text());
        return;
      }
      refreshLibrary();
    } catch (e) {
      console.error("Failed to update project", e);
    }
  };

  const DEFAULT_STEMS = ["vocals", "drums", "bass", "guitar", "piano", "other"];

  const stems = useRef<Record<string, HTMLAudioElement>>({});
  const stemObjectUrls = useRef<Record<string, string>>({});

  // Initialize stems with empty Audio elements if they don't exist
  useEffect(() => {
    [...DEFAULT_STEMS, "original"].forEach((stem) => {
      if (!stems.current[stem]) {
        stems.current[stem] = Object.assign(new Audio(), {
          crossOrigin: "anonymous",
        });
      }
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const loadStemsFromPath = async (
    stemsMap: Record<string, string>,
    fallbackDuration?: number | null,
    projectLoadToken?: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    const isCurrentLoad = () =>
      projectLoadToken === undefined ||
      projectLoadTokenRef.current === projectLoadToken;

    Object.values(stems.current).forEach((audio) => {
      audio.src = "";
    });
    Object.values(stemObjectUrls.current).forEach((url) => {
      URL.revokeObjectURL(url);
    });
    stemObjectUrls.current = {};

    const firstStemKey = Object.keys(stemsMap)[0];
    if (!firstStemKey) return;

    if (isCurrentLoad()) {
      if (isValidDuration(fallbackDuration)) {
        durationGuardRef.current = fallbackDuration;
        setDuration(fallbackDuration);
        setDurationReady(true);
      } else {
        setDurationReady(false);
      }
    }

    const firstStemEl = stems.current[firstStemKey];
    let cancelMetadataWait = () => {};
    const metadataReady = new Promise<void>((resolve) => {
      let resolved = false;
      const resolveOnce = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };
      const cleanup = () => {
        firstStemEl.removeEventListener("loadedmetadata", onMetadata);
        firstStemEl.removeEventListener("durationchange", onDurationChange);
        firstStemEl.removeEventListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      const applyDuration = () => {
        const rawDuration = firstStemEl.duration;
        if (isValidDuration(rawDuration) && isCurrentLoad()) {
          durationGuardRef.current = rawDuration;
          setDuration(rawDuration);
          setDurationReady(true);
        }
      };
      const onMetadata = () => {
        if (isValidDuration(firstStemEl.duration)) {
          applyDuration();
          cleanup();
          resolveOnce();
        }
      };
      const onDurationChange = () => {
        if (isValidDuration(firstStemEl.duration)) {
          applyDuration();
          cleanup();
          resolveOnce();
        }
      };
      const onError = () => {
        cleanup();
        resolveOnce();
      };
      const onAbort = () => {
        cleanup();
        resolveOnce();
      };

      cancelMetadataWait = () => {
        cleanup();
        resolveOnce();
      };
      firstStemEl.addEventListener("loadedmetadata", onMetadata);
      firstStemEl.addEventListener("durationchange", onDurationChange);
      firstStemEl.addEventListener("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    const loadResults = await Promise.all(
      Object.entries(stemsMap).map(async ([stemName, url]) => {
        if (!stems.current[stemName]) {
          stems.current[stemName] = Object.assign(new Audio(), {
            crossOrigin: "anonymous",
          });
        }
        try {
          const resp = await authFetch(url, { signal });
          if (!resp.ok) {
            console.error(`Failed to load stem ${stemName}`, await resp.text());
            return false;
          }
          const blobUrl = URL.createObjectURL(await resp.blob());
          if (!isCurrentLoad()) {
            URL.revokeObjectURL(blobUrl);
            return false;
          }
          stemObjectUrls.current[stemName] = blobUrl;
          stems.current[stemName].src = blobUrl;
          return true;
        } catch (e) {
          if (!signal?.aborted) {
            console.error(`Failed to load stem ${stemName}`, e);
          }
          return false;
        }
      }),
    );

    if (!loadResults[0]) cancelMetadataWait();
    await metadataReady;
  };

  const loadProject = async (p: SongProject) => {
    localUploadRef.current?.abort();
    if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
    localAudioUrlRef.current = null;
    if (importRef.current) {
      importRef.current.abort();
      importRef.current = null;
      setLoading(false);
      setImportProgress(null);
    }
    resumableImport.current = null;
    setCanResumeImport(false);
    projectLoadAbortRef.current?.abort();
    const abortController = new AbortController();
    projectLoadAbortRef.current = abortController;
    const loadToken = ++projectLoadTokenRef.current;
    const savedState = buildSavedProjectState(p);
    const audioSource = selectProjectAudioSource(p, API_URL);

    setResult(savedState.result);
    setStructure(savedState.structure);
    setNowPlaying({ title: p.title, artist: p.artist });
    setCurrentProjectId(p.id);
    setCurrentTime(0);
    setSliderTime(0);
    setIsPlaying(false);
    setIsStructureLoading(false);

    durationGuardRef.current = savedState.fallbackDuration ?? 0;
    if (savedState.fallbackDuration !== null) {
      setDuration(savedState.fallbackDuration);
      setDurationReady(true);
    } else {
      setDuration(0);
      setDurationReady(false);
    }

    if (audioSource.kind === "stems") {
      const pathParts = audioSource.stemsPath.split(/[/\\]/);
      const relPath = pathParts.slice(-2).join("/");
      const defaultStemsMap: Record<string, string> = {
        drums: `${API_URL}/api/analysis/audio/${relPath}/drums.mp3`,
        bass: `${API_URL}/api/analysis/audio/${relPath}/bass.mp3`,
        other: `${API_URL}/api/analysis/audio/${relPath}/other.mp3`,
        vocals: `${API_URL}/api/analysis/audio/${relPath}/vocals.mp3`,
      };
      await loadStemsFromPath(
        defaultStemsMap,
        savedState.fallbackDuration,
        loadToken,
        abortController.signal,
      );
      if (projectLoadTokenRef.current !== loadToken) return;
      setVolumes({ drums: 80, bass: 80, other: 80, vocals: 80 });
      setMutes({ drums: false, bass: false, other: false, vocals: false });
      setSolos({ drums: false, bass: false, other: false, vocals: false });
    } else if (audioSource.kind === "original") {
      Object.values(stems.current).forEach((audio) => (audio.src = ""));
      const originalEl = stems.current.original;
      setVolumes({ original: 80 });
      setMutes({ original: false });
      setSolos({ original: false });
      const metadataReady = loadAudioMetadata(
        originalEl,
        audioSource.url,
        (mediaDuration) => {
          if (projectLoadTokenRef.current !== loadToken) return;
          durationGuardRef.current = mediaDuration;
          setDuration(mediaDuration);
          setDurationReady(true);
        },
        abortController.signal,
      );
      if (p.sections.length === 0 && savedState.fallbackDuration === null) {
        await metadataReady;
        if (projectLoadTokenRef.current !== loadToken) return;
      }
    } else {
      Object.values(stems.current).forEach((audio) => (audio.src = ""));
      setVolumes({});
      setMutes({});
      setSolos({});
    }

    const structureRequest = buildStructureRequest(p, durationGuardRef.current);
    if (!structureRequest) return;

    setIsStructureLoading(true);
    try {
      const structureRes = await authFetch(
        `${API_URL}/api/analysis/structure`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(structureRequest),
          signal: abortController.signal,
        },
      );

      const structureData = structureRes.ok
        ? ((await structureRes.json()) as StructureResult)
        : null;

      if (projectLoadTokenRef.current !== loadToken) return;

      if (
        structureData &&
        !structureData.error &&
        structureData.sections &&
        structureData.sections.length > 0
      ) {
        setStructure(structureData);
      }
    } catch (e) {
      if (!abortController.signal.aborted) {
        console.error("Failed to load project data", e);
      }
    } finally {
      if (projectLoadTokenRef.current === loadToken) {
        setIsStructureLoading(false);
      }
    }
  };

  const handleYoutubeImport = async (resume = false) => {
    if (!accountId || (!resume && !urlInput)) return;
    const existing = resumableImport.current;
    if (resume && (!existing || existing.accountId !== accountId)) return;
    importRef.current?.abort();
    const controller = new AbortController();
    importRef.current = controller;
    setCanResumeImport(false);
    if (!resume) resumableImport.current = null;
    setLoading(true);
    setError(null);
    setImportProgress({ stage: "⏳ Starting import...", progress: 0 });

    try {
      let jobId = existing?.id;
      if (!resume) {
        const response = await authFetch(`${API_URL}/api/import/start-analyze-quick-job`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: urlInput }),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Could not start import (HTTP ${response.status}).`);
        const data = await response.json();
        if (data.status === "error" || typeof data.job_id !== "string" || !data.job_id) {
          throw new Error("Could not start import.");
        }
        jobId = data.job_id;
      }
      if (!jobId || controller.signal.aborted) return;
      resumableImport.current = { id: jobId, accountId };
      const statusData = await pollJob<AnalysisResult>({
        request: (signal) => authFetch(`${API_URL}/api/import/status/${encodeURIComponent(jobId)}`, { signal }),
        onProgress: (status: JobStatus<AnalysisResult>) => setImportProgress({
          stage: status.stage || "...",
          progress: status.progress ?? 0,
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      resumableImport.current = null;
      if (statusData.status !== "done" || !statusData.result) {
        throw new Error(statusData.error || "Import did not complete.");
      }

      const data: AnalysisResult = statusData.result;
      setResult({ ...data, original_path: data.original_path });
      const trackTitle = data.title || "Unknown Track";
      const trackArtist = data.artist || "Unknown Artist";
      setNowPlaying({ title: trackTitle, artist: trackArtist });
      setCurrentProjectId(null);
      setUrlInput("");

      const originalPathOnServer = data.original_path;
      setStructure(null);
      setIsPlaying(false);
      setCurrentTime(0);
      setSliderTime(0);
      if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
      localAudioUrlRef.current = null;

      // Set duration from the quick analysis result
      if (data.duration_seconds && data.duration_seconds > 0) {
        durationGuardRef.current = data.duration_seconds;
        setDuration(data.duration_seconds);
        setDurationReady(true);
      }

      // Load the original track for playback
      Object.values(stems.current).forEach((audio) => (audio.src = ""));
      if (originalPathOnServer) {
        const originalEl = stems.current.original;
        setDurationReady(false);
        const onLocalMetadata = () => {
          const rawDuration = originalEl.duration;
          if (Number.isFinite(rawDuration) && rawDuration > 0) {
            durationGuardRef.current = rawDuration;
            setDuration(rawDuration);
            setDurationReady(true);
          }
          originalEl.removeEventListener("loadedmetadata", onLocalMetadata);
        };
        originalEl.addEventListener("loadedmetadata", onLocalMetadata);

        originalEl.src = `${API_URL}/api/analysis/audio/${originalPathOnServer}`;
        setVolumes({ original: 80 });
        setMutes({ original: false });
        setSolos({ original: false });
      } else {
        setVolumes({});
        setMutes({});
        setSolos({});
      }

    } catch (e: unknown) {
      if (!controller.signal.aborted) {
        setError(e instanceof Error ? e.message : "Import failed.");
        setCanResumeImport(Boolean(resumableImport.current));
      }
    } finally {
      if (importRef.current === controller) {
        importRef.current = null;
        setLoading(false);
        setImportProgress(null);
      }
    }
  };

  const fileInputRef = useRef<HTMLInputElement>(null);
  const lyricsScrollRef = useRef<HTMLDivElement>(null);

  // ── Pitch-shift pipeline (Tone.js) ─────────────────────────────────────
  const pitchShiftRef = useRef<PitchShift | null>(null);
  const stemGainNodesRef = useRef<Record<string, GainNode>>({});
  const audioPipelineInitializedRef = useRef(false);

  const initAudioPipeline = () => {
    if (audioPipelineInitializedRef.current) return;
    audioPipelineInitializedRef.current = true; // Guard before any async yields
    try {
      const toneCtx = getContext().rawContext as AudioContext;
      const ps = new PitchShift({
        pitch: transposeSteps,
        windowSize: transposeSteps < 0 ? 0.2 : 0.1,
      });
      ps.toDestination();
      pitchShiftRef.current = ps;
      Object.keys(stems.current).forEach((k) => {
        try {
          const source = toneCtx.createMediaElementSource(stems.current[k]);
          const gain = toneCtx.createGain();
          stemGainNodesRef.current[k] = gain;
          const anySolo = Object.values(solos).some((isSoloed) => isSoloed);
          applyLiveStemGain(
            stems.current[k],
            gain,
            calculateStemGain(
              volumes[k],
              masterVol,
              Boolean(mutes[k]),
              Boolean(solos[k]),
              anySolo,
            ),
          );
          source.connect(gain);
          // ps.input is a Tone.Gain wrapper; .input on that gives the native GainNode
          gain.connect((ps as any).input.input as GainNode);
        } catch (e) {
          console.warn(`[PitchShift] stem "${k}" pipeline error:`, e);
        }
      });
    } catch (e) {
      console.warn("[PitchShift] initAudioPipeline error:", e);
      audioPipelineInitializedRef.current = false; // Allow retry
    }
  };
  // ────────────────────────────────────────────────────────────────────────

  const isManualScrollRef = useRef<boolean>(false);
  const manualScrollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const [isDragging, setIsDragging] = useState(false);
  const [sliderTime, setSliderTime] = useState(0);
  const lastLyricIndexRef = useRef<number | null>(null);
  const durationGuardRef = useRef(0);

  // ── Metronome scheduler refs ────────────────────────────────────────────
  /** Web Audio clock time of the next beat to schedule */
  const metroNextBeatTimeRef = useRef<number>(0);
  /** Which beat within the measure we're on (0 = beat 1 accent) */
  const metroBeatCountRef = useRef<number>(0);
  /** setTimeout handle for the lookahead scheduler tick */
  const metroSchedulerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // ────────────────────────────────────────────────────────────────────────
  const clampTime = (value: number, max: number) => {
    if (!Number.isFinite(value)) return 0;
    if (!Number.isFinite(max) || max <= 0) return Math.max(0, value);
    return Math.max(0, Math.min(value, max));
  };
  const readDuration = () => {
    const activeStemKey = Object.keys(stems.current).find(k => stems.current[k].src) || Object.keys(stems.current)[0];
    if (!activeStemKey) return 0;
    const rawDuration = stems.current[activeStemKey].duration;
    if (Number.isFinite(rawDuration) && rawDuration > 0) {
      durationGuardRef.current = rawDuration;
      return rawDuration;
    }
    return durationGuardRef.current;
  };
  const syncStemsToTime = React.useCallback(
    (time: number) => {
      const safeDuration = readDuration();
      const clamped = clampTime(time, safeDuration);
      const audioElements = Object.values(stems.current);

      // Synchronous tight loop for simultaneous property updates.
      // This ensures the browser receives all seek requests in the same execution block.
      audioElements.forEach((a) => {
        a.currentTime = clamped;
      });

      setCurrentTime(clamped);
      setSliderTime(clamped);
      return clamped;
    },
    [setCurrentTime, setSliderTime],
  );
  // Apply volumes and mutes/solos — uses GainNodes once the pipeline is live
  useEffect(() => {
    const anySolo = Object.values(solos).some((s) => s);
    Object.keys(stems.current).forEach((k) => {
      const vol = calculateStemGain(
        volumes[k],
        masterVol,
        Boolean(mutes[k]),
        Boolean(solos[k]),
        anySolo,
      );

      const gainNode = stemGainNodesRef.current[k];
      applyLiveStemGain(stems.current[k], gainNode, vol);
    });
  }, [volumes, mutes, solos, masterVol]);

  // Update pitch shifter when transposeSteps changes
  useEffect(() => {
    if (pitchShiftRef.current) {
      pitchShiftRef.current.pitch = transposeSteps;
      // Increase window size for downward shifts to mitigate static/artifacts
      pitchShiftRef.current.windowSize = transposeSteps < 0 ? 0.2 : 0.1;
    }
  }, [transposeSteps]);

  // ── Metronome lookahead scheduler ───────────────────────────────────────
  // Uses the Web Audio API clock (audioCtx.currentTime) for drift-free
  // timing. A short setTimeout loop schedules oscillator nodes 100 ms ahead,
  // which fully decouples click accuracy from JS timer jitter.
  // Derived state to control metronome lifecycle
  const isMetroActive = metronomeEnabled && (isPlaying || isCountingIn);

  useEffect(() => {
    // Stop any running scheduler before (re-)starting or disabling
    if (metroSchedulerRef.current !== null) {
      clearTimeout(metroSchedulerRef.current);
      metroSchedulerRef.current = null;
    }

    if (!isMetroActive) return;

    const bpm = result?.bpm ?? 120;
    const beatsPerMeasure = result?.time_signature ?? 4;
    const beatInterval = 60 / bpm; // seconds per beat

    const SCHEDULE_AHEAD_SECS = 0.1; // how far ahead to schedule
    const TICK_MS = 25; // scheduler poll interval

    // Ensure the AudioContext is running (requires a prior user gesture)
    if (audioCtx.state === "suspended") audioCtx.resume();

    // Kick off the first beat slightly in the future so the first
    // oscillator is always scheduled ahead of the current clock
    metroNextBeatTimeRef.current = audioCtx.currentTime + 0.05;
    metroBeatCountRef.current = 0;

    const tick = () => {
      // Schedule every beat that falls within the lookahead window
      while (
        metroNextBeatTimeRef.current <
        audioCtx.currentTime + SCHEDULE_AHEAD_SECS
      ) {
        const isAccent = metroBeatCountRef.current === 0;
        scheduleMetroClick(metroNextBeatTimeRef.current, isAccent);
        metroNextBeatTimeRef.current += beatInterval;
        metroBeatCountRef.current =
          (metroBeatCountRef.current + 1) % beatsPerMeasure;
      }
      // Re-schedule this tick
      metroSchedulerRef.current = setTimeout(tick, TICK_MS);
    };

    tick();

    return () => {
      if (metroSchedulerRef.current !== null) {
        clearTimeout(metroSchedulerRef.current);
        metroSchedulerRef.current = null;
      }
    };
  }, [isMetroActive, result?.bpm, result?.time_signature]);
  // ────────────────────────────────────────────────────────────────────────

  // Sync time
  useEffect(() => {
    const interval = setInterval(() => {
      if (isPlaying) {
        const activeStemKey = Object.keys(stems.current).find(k => stems.current[k].src) || Object.keys(stems.current)[0];
        if (!activeStemKey) return; // No stems to play
        const current = stems.current[activeStemKey].currentTime;
        const safeDuration = readDuration();
        const safeCurrent = clampTime(current, safeDuration);
        setCurrentTime(safeCurrent);
        if (!isDragging) {
          setSliderTime(safeCurrent);
        }

        if (
          result?.lyrics &&
          !isManualScrollRef.current &&
          lyricsScrollRef.current
        ) {
          const lyrics = result.lyrics;
          let activeIdx = lyrics.findIndex(
            (l) => l.start <= current && l.end >= current,
          );
          if (
            activeIdx === -1 &&
            lyrics.length > 0 &&
            current > lyrics[lyrics.length - 1].end
          ) {
            activeIdx = lyrics.length - 1;
          }
          if (activeIdx !== -1 && lastLyricIndexRef.current !== activeIdx) {
            lastLyricIndexRef.current = activeIdx;
            const container = lyricsScrollRef.current;
            const activeElem = container.children[activeIdx] as HTMLElement;
            if (activeElem) {
              const scrollTarget =
                activeElem.offsetTop -
                container.clientHeight / 2 +
                activeElem.clientHeight / 2;
              container.scrollTo({
                top: scrollTarget,
                behavior: "smooth",
              });
            }
          }
        }
      }
    }, 100);
    return () => clearInterval(interval);
  }, [isPlaying, result, isDragging]);

  // Handle playback end (repeat and play/pause icon)
  useEffect(() => {
    const activeStemKey = Object.keys(stems.current).find(k => stems.current[k].src) || Object.keys(stems.current)[0];
    if (!activeStemKey) return;
    const firstAudioElement = stems.current[activeStemKey];
    const handleEnded = () => {
      if (repeatEnabled) {
        syncStemsToTime(0);
        Object.values(stems.current).forEach((a) => a.play());
      } else {
        setIsPlaying(false);
      }
    };
    firstAudioElement.addEventListener("ended", handleEnded);
    return () => {
      firstAudioElement.removeEventListener("ended", handleEnded);
    };
  }, [repeatEnabled, syncStemsToTime]);

  const handleManualScroll = (_e: React.UIEvent<HTMLDivElement>) => {
    isManualScrollRef.current = true;
    if (manualScrollTimeoutRef.current !== null) {
      clearTimeout(manualScrollTimeoutRef.current);
      manualScrollTimeoutRef.current = null;
    }
    manualScrollTimeoutRef.current = setTimeout(() => {
      isManualScrollRef.current = false;
      manualScrollTimeoutRef.current = null;
    }, 3000);
  };

  const handlePlayPause = async () => {
    if (isPlaying) {
      Object.values(stems.current).forEach((a) => a.pause());
      setIsPlaying(false);
      return;
    }

    // Capture the time we want to start from.
    // If we are currently dragging the slider, use that value.
    // Otherwise, we use the current tracked time.
    const targetTime = isDragging ? sliderTime : currentTime;

    // If we were dragging, we need to finalize the seek across all stems.
    if (isDragging) {
      setIsDragging(false);
      syncStemsToTime(targetTime);
    }

    // Resume Tone.js AudioContext (required by browser autoplay policy)
    await toneStart();
    initAudioPipeline();

    // Count-in logic
    if (countInEnabled) {
      setIsCountingIn(true);
      const bpm = result?.bpm ?? 120;
      const beatIntervalMs = (60 / bpm) * 1000;
      let count = 0;
      const interval = setInterval(() => {
        // If metronome is enabled, the scheduler handles clicks.
        // Otherwise, we play a manual click for the count-in.
        if (!metronomeEnabled) playClick();
        count++;
        if (count >= 4) {
          clearInterval(interval);
          setIsCountingIn(false);
          // Final sync before starting playback to ensure all stems are aligned
          syncStemsToTime(targetTime);
          Object.values(stems.current).forEach((a) => a.play());
          setIsPlaying(true);
        }
      }, beatIntervalMs);
      return;
    }

    // Normal play (resume)
    Object.values(stems.current).forEach((a) => a.play());
    setIsPlaying(true);
  };

  const skipToStart = () => {
    // Explicitly reset to start
    syncStemsToTime(0);
    // If not playing, we don't auto-start unless preferred.
    // The previous logic called handlePlayPause(), which we'll keep for consistency
    // with "restart and play" behavior, but now it will correctly use targetTime=0.
    if (!isPlaying) handlePlayPause();
  };

  const seekTime = (offset: number) => {
    // Use the latest audio clock if playing, otherwise the state
    const activeStemKey = Object.keys(stems.current).find(k => stems.current[k].src) || Object.keys(stems.current)[0];
    const baseTime =
      isPlaying && activeStemKey
        ? stems.current[activeStemKey].currentTime
        : currentTime;
    syncStemsToTime(baseTime + offset);
  };

  const jumpToTime = (time: number) => {
    // Ensure the value is a real number even if the API returned a string
    const parsed = parseFloat(String(time));
    if (!Number.isFinite(parsed) || parsed < 0) return;
    syncStemsToTime(parsed);
  };

  // Auto-sync lyrics if a project is created AFTER lyrics were loaded
  React.useEffect(() => {
    if (currentProjectId && result?.lyrics && result.lyrics.length > 0) {
      authFetch(`${API_URL}/api/songs/${currentProjectId}/lyrics`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lyrics: result.lyrics }),
      }).catch((e) => console.error("Failed to auto-sync lyrics to library:", e));
    }
  }, [currentProjectId, result?.lyrics, authFetch]);

  // Auto-sync structure if a project is created AFTER structure was loaded
  React.useEffect(() => {
    if (currentProjectId && structure?.sections && structure.sections.length > 0) {
      authFetch(`${API_URL}/api/songs/${currentProjectId}/structure`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sections: structure.sections }),
      }).catch((e) => console.error("Failed to auto-sync structure to library:", e));
    }
  }, [currentProjectId, structure?.sections, authFetch]);

  // Auto-sync chords if a project is created AFTER chords were loaded
  React.useEffect(() => {
    if (currentProjectId && result?.chords && result.chords.length > 0) {
      authFetch(`${API_URL}/api/songs/${currentProjectId}/chords`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chords: result.chords }),
      }).catch((e) => console.error("Failed to auto-sync chords to library:", e));
    }
  }, [currentProjectId, result?.chords, authFetch]);

  const saveStructureSections = async (sections: Section[]) => {
    setStructure({ sections });
    if (!currentProjectId) return;
    try {
      const resp = await authFetch(
        `${API_URL}/api/songs/${currentProjectId}/structure`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sections }),
        },
      );
      if (!resp.ok) {
        console.error("Failed to save song structure", await resp.text());
        alert("Saved locally, but failed to sync structure to the server.");
      }
    } catch (e) {
      console.error("Failed to save song structure", e);
      alert("Saved locally, but failed to sync structure to the server.");
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (
      f &&
      (f.type === "audio/mpeg" ||
        f.name.endsWith(".mp3") ||
        f.type.includes("audio/"))
    ) {
      analyzeFile(f);
    } else {
      setError("Please select a valid Audio file.");
    }
  };

  const triggerFileInput = () => fileInputRef.current?.click();

  const toPreviewStemPlayback = (signedStems: Record<string, string>) => {
    for (const [name, url] of Object.entries(signedStems)) {
      // The short-lived URL is its own access grant. Don't attach user tokens to storage requests.
      if (stems.current[name]) stems.current[name].src = url;
    }
  };

  const displayCatalogAudio = (remote: PreviewStatus, signal: AbortSignal, originalOnly = false) => {
    const tracks = originalOnly ? {} : remote.stems ?? {};
    const names = Object.keys(tracks);
    for (const audio of Object.values(stems.current)) {
      audio.pause();
      audio.removeAttribute("src");
    }
    setIsPlaying(false);
    setCurrentTime(0);
    setSliderTime(0);
    setVolumes(Object.fromEntries((names.length ? names : ["original"]).map(name => [name, 80])));
    setMutes({});
    setSolos({});
    setResult(current => current && ({...current,extracted_stems:names.length ? tracks : undefined}));
    if (names.length) toPreviewStemPlayback(tracks);
    else if (remote.originalUrl) void loadAudioMetadata(stems.current.original, remote.originalUrl, value => {
      durationGuardRef.current = value;
      setDuration(value);
      setDurationReady(true);
    }, signal);
  };

  const updateCatalogStems = async () => {
    if (!previewJob || previewJob.owner !== accountId || selectingStems) return;
    const controller = localUploadRef.current;
    if (!controller || controller.signal.aborted) return;
    setSelectingStems(true);
    setError(null);
    try {
      const session = (await supabase.auth.getSession()).data.session;
      if (session?.user.id !== accountId) throw new Error("Please sign in again.");
      const remote = await selectPreviewStems(previewJob.id,pickedStems,session.access_token,controller.signal);
      if (controller.signal.aborted || localUploadRef.current !== controller) return;
      setPickedStems(remote.selected ?? []);
      setSavedStems(remote.selected ?? []);
      displayCatalogAudio(remote,controller.signal);
    } catch (e: unknown) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Track selection did not finish.");
    } finally {
      if (!controller.signal.aborted && localUploadRef.current === controller) setSelectingStems(false);
    }
  };

  const playStoredPreviewOriginal = async () => {
    if (!previewJob || previewJob.owner !== accountId || !session) return;
    const controller = localUploadRef.current;
    if (!controller || controller.signal.aborted) return;
    try {
      const data = await readPreviewStatus(previewJob.id, session.access_token, controller.signal, STRICT_LINK_PREVIEW);
      if (controller.signal.aborted || !data.originalUrl) return;
      if (STRICT_LINK_PREVIEW) { displayCatalogAudio(data,controller.signal,true); return; }
      for (const audio of Object.values(stems.current)) {
        audio.pause();
        audio.removeAttribute("src");
      }
      setIsPlaying(false);
      setCurrentTime(0);
      setSliderTime(0);
      setResult(current => current && ({...current, extracted_stems: undefined}));
      setVolumes({original: 80});
      setMutes({original: false});
      setSolos({original: false});
      void loadAudioMetadata(stems.current.original, data.originalUrl, (value) => {
        durationGuardRef.current = value;
        setDuration(value);
        setDurationReady(true);
      }, controller.signal);
    } catch (e: unknown) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Private playback failed.");
    }
  };

  const refreshPreviewStems = async () => {
    if (!previewJob || previewJob.owner !== accountId || !session) return;
    const controller = localUploadRef.current;
    if (!controller || controller.signal.aborted) return;
    try {
      const data = await readPreviewStatus(previewJob.id, session.access_token, controller.signal, STRICT_LINK_PREVIEW);
      if (controller.signal.aborted) return;
      if (STRICT_LINK_PREVIEW) { displayCatalogAudio(data,controller.signal); return; }
      if (!data.stems || Object.keys(data.stems).length !== 4) return;
      for (const audio of Object.values(stems.current)) {
        audio.pause();
        audio.removeAttribute("src");
      }
      toPreviewStemPlayback(data.stems);
      setIsPlaying(false);
      setCurrentTime(0);
      setSliderTime(0);
      setVolumes(Object.fromEntries(Object.keys(data.stems).map(name => [name,80])));
      setMutes({});
      setSolos({});
      setResult(current => current && ({...current, extracted_stems: data.stems}));
    } catch (e: unknown) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Private stems are unavailable.");
    }
  };

  const acceptPreviewResult = (remote: PreviewStatus, accountId: string) => {
    const summary = remote.analysis;
    if (!summary) return;
    setPreviewJob({id: remote.jobId, owner: accountId});
    setResult({
      bpm: summary.bpm,
      key: summary.key,
      time_signature: summary.timeSignature,
      duration_seconds: summary.durationSeconds,
      chords: summary.chords,
    });
    if (remote.stems && Object.keys(remote.stems).length === 4) {
      const stemNames = Object.keys(remote.stems);
      for (const audio of Object.values(stems.current)) {
        audio.pause();
        audio.removeAttribute("src");
      }
      toPreviewStemPlayback(remote.stems);
      setResult((current) => current && ({ ...current, extracted_stems: remote.stems }));
      setVolumes(Object.fromEntries(stemNames.map((name) => [name, 80])));
      setMutes({});
      setSolos({});
      setDuration(summary.durationSeconds);
      durationGuardRef.current = summary.durationSeconds;
      setDurationReady(true);
      setCurrentTime(0);
      setSliderTime(0);
      setIsPlaying(false);
    }
    setDuration(summary.durationSeconds);
    durationGuardRef.current = summary.durationSeconds;
    setDurationReady(true);
  };

  const handleCatalogImport = async () => {
    if (!STRICT_LINK_PREVIEW || !accountId || loading || selectingStems) return;
    importRef.current?.abort();
    localUploadRef.current?.abort();
    projectLoadAbortRef.current?.abort();
    const controller = new AbortController();
    localUploadRef.current = controller;
    setError(null);
    setNowPlaying(null);
    setLoading(true);
    setPreviewJob(null);
    setResult(null);
    setStructure(null);
    setCurrentProjectId(null);
    setIsPlaying(false);
    setCurrentTime(0);
    setSliderTime(0);
    setDuration(0);
    setDurationReady(false);
    durationGuardRef.current = 0;
    for (const audio of Object.values(stems.current)) {
      audio.pause();
      audio.removeAttribute("src");
    }
    try {
      const {data: {session: catalogSession}} = await supabase.auth.getSession();
      if (controller.signal.aborted) return;
      if (catalogSession?.user.id !== accountId) throw new Error("Please sign in again to test this link.");
      const remote = await runCatalogPreview(urlInput, catalogSession.access_token, controller.signal,
        (stage) => setImportProgress({stage, progress: 0}));
      if (controller.signal.aborted || localUploadRef.current !== controller || !remote.analysis) return;
      setNowPlaying({title: "Vocal Sample 37", artist: "Enlia"});
      acceptPreviewResult(remote, accountId);
      setPickedStems(remote.selected ?? []);
      setSavedStems(remote.selected ?? []);
      displayCatalogAudio(remote,controller.signal,true);
    } catch (e: unknown) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "The verified link could not be imported.");
    } finally {
      if (!controller.signal.aborted && localUploadRef.current === controller) {
        setLoading(false);
        setImportProgress(null);
      }
    }
  };

  const analyzeFile = async (selectedFile: File) => {
    if (!accountId) return;
    importRef.current?.abort();
    importRef.current = null;
    resumableImport.current = null;
    setCanResumeImport(false);
    projectLoadAbortRef.current?.abort();
    projectLoadTokenRef.current++;
    localUploadRef.current?.abort();
    const controller = new AbortController();
    localUploadRef.current = controller;
    setLoading(true);
    setError(null);
    setImportProgress({ stage: "Uploading for quick analysis…", progress: 0 });
    setResult(null);
    setStructure(null);
    setCurrentProjectId(null);
    const fileName = selectedFile.name.replace(/\.[^.]+$/, "");
    setNowPlaying({ title: fileName, artist: WORKSPACE_PREVIEW ? "Private Preview" : "Local Upload" });
    setPreviewJob(null);
    setCurrentTime(0);
    setSliderTime(0);
    setIsPlaying(false);
    durationGuardRef.current = 0;
    setDuration(0);
    setDurationReady(false);

    for (const audio of Object.values(stems.current)) {
      audio.pause();
      audio.removeAttribute("src");
    }
    if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
    const originalUrl = URL.createObjectURL(selectedFile);
    localAudioUrlRef.current = originalUrl;
    void loadAudioMetadata(stems.current.original, originalUrl, (seconds) => {
      if (localAudioUrlRef.current !== originalUrl) return;
      durationGuardRef.current = seconds;
      setDuration(seconds);
      setDurationReady(true);
    }, controller.signal);
    setVolumes({ original: 80 });
    setMutes({ original: false });
    setSolos({ original: false });

    try {
      const { data: { session: uploadSession } } = await supabase.auth.getSession();
      if (controller.signal.aborted) return;
      if (uploadSession?.user.id !== accountId) throw new Error("Please sign in again to analyze this file.");
      if (WORKSPACE_PREVIEW) {
        const remote = await runWorkspacePreview(selectedFile, previewMode, uploadSession.access_token, controller.signal,
          (stage) => setImportProgress({ stage, progress: 0 }));
        if (controller.signal.aborted || localUploadRef.current !== controller || !remote.analysis) return;
        acceptPreviewResult(remote, accountId);
        setLoading(false);
        setImportProgress(null);
        return;
      }
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${API_URL}/api/import/analyze-quick`, true);
      xhr.timeout = 120000;
      xhr.setRequestHeader("Authorization", `Bearer ${uploadSession.access_token}`);
      controller.signal.addEventListener("abort", () => xhr.abort(), { once: true });
      xhr.upload.onprogress = (event) => {
        if (controller.signal.aborted || !event.lengthComputable) return;
        const progress = Math.round(event.loaded / event.total * 100);
        setImportProgress({ stage: progress === 100 ? "Analyzing…" : "Uploading for quick analysis…", progress });
      };
      xhr.onload = () => {
        if (controller.signal.aborted) return;
        try {
          const data: AnalysisResult & { detail?: unknown } = JSON.parse(xhr.responseText);
          if (xhr.status < 200 || xhr.status >= 300 || data.status !== "success" || data.error) {
            const detail = typeof data.detail === "string" ? data.detail : null;
            setError(data.error || data.message || detail || `Analysis failed (HTTP ${xhr.status}). Original playback is still available.`);
            return;
          }
          setResult(data);
        } catch {
          setError(`Analysis returned an unexpected response (HTTP ${xhr.status}). Original playback is still available.`);
        }
      };
      xhr.onerror = () => { if (!controller.signal.aborted) setError("Analysis service could not be reached. Original playback is still available."); };
      xhr.ontimeout = () => setError("Analysis timed out. Original playback is still available.");
      xhr.onloadend = () => {
        if (localUploadRef.current !== controller) return;
        setLoading(false);
        setImportProgress(null);
      };
      const form = new FormData();
      form.append("file", selectedFile);
      xhr.send(form);
    } catch (e: unknown) {
      if (localUploadRef.current !== controller || controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Could not start analysis.");
      setLoading(false);
      setImportProgress(null);
    }
  };

  // ── Separate Stems Function ────────────────────────────────────────────────
  const handleSeparateStems = async () => {
    if (!result || (!result.original_path && !currentProjectId)) {
      setError("No audio loaded to separate stems.");
      return;
    }
    if (selectedStems.length === 0) {
      setError("Please select at least one stem to separate.");
      return;
    }

    setShowSeparateStemsModal(false);
    setIsSeparatingStems(true);
    setSeparateStemsProgress(0);
    setImportProgress({
      stage: "🎚️ Separating stems...",
      progress: 0,
    }); // Reuse import progress indicator for now

    try {
      const apiEndpoint = `${API_URL}/api/import/separate-stems`;

      // If we have an original_path (from local upload or URL quick analysis)
      // use that to tell the backend where the file is.
      if (!result.original_path && currentProjectId) {
        // If it's a library project without separated stems, we need to
        // figure out how to pass the source file to the Python engine.
        // For now, this branch is not fully implemented as original_path
        // is designed for the current session's analysis.
        setError(
          "Stem separation for existing library projects not yet fully implemented.",
        );
        setIsSeparatingStems(false);
        setImportProgress(null);
        return;
      }
      if (!result.original_path) {
        setError("Cannot determine source file for stem separation.");
        setIsSeparatingStems(false);
        setImportProgress(null);
        return;
      }

      const resp = await authFetch(apiEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stems: selectedStems,
          file_path: result.original_path,
        }),
      });

      if (!resp.ok) {
        let errorMsg = `Stem separation failed: HTTP ${resp.status}`;
        try {
          const errData = await resp.json();
          errorMsg = errData.message || errorMsg;
        } catch {
          // response is not json
        }
        setError(errorMsg);
        return;
      }

      const data: { extracted_stems: Record<string, string> } =
        await resp.json();

      if (
        data.extracted_stems &&
        Object.keys(data.extracted_stems).length > 0
      ) {
        // Preserve current time and play state
        const savedTime = currentTime;
        const wasPlaying = isPlaying;

        // Update the result state with the new extracted stems
        setResult((prev) => ({
          ...prev,
          extracted_stems: data.extracted_stems,
        }));
        // Load the newly separated stems into the audio elements
        await loadStemsFromPath(data.extracted_stems);

        // Reset mixer states for the newly loaded stems
        const initialVolumes: Record<string, number> = {};
        const initialMutes: Record<string, boolean> = {};
        const initialSolos: Record<string, boolean> = {};
        Object.keys(data.extracted_stems).forEach((stem) => {
          initialVolumes[stem] = 80;
          initialMutes[stem] = false;
          initialSolos[stem] = false;
        });
        setVolumes(initialVolumes);
        setMutes(initialMutes);
        setSolos(initialSolos);

        // Restore time and playback
        syncStemsToTime(savedTime);
        if (wasPlaying) {
          Object.values(stems.current).forEach((a) => {
            if (a.src) a.play();
          });
        }
      } else {
        setError("Stem separation returned no stems.");
      }
    } catch (e: any) {
      setError("Network error during stem separation: " + e.message);
    } finally {
      setIsSeparatingStems(false);
      setImportProgress(null);
    }
  };

  const formatTime = (sec: number) => {
    if (!Number.isFinite(sec) || sec < 0) return "00:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
  };

  const setMixerVolume = (stem: string, val: number) => {
    setVolumes((prev) => ({ ...prev, [stem]: val }));
  };

  const toggleMute = (stem: string) => {
    setMutes((prev) => ({ ...prev, [stem]: !prev[stem] }));
  };

  const toggleSolo = (stem: string) => {
    setSolos((prev) => ({ ...prev, [stem]: !prev[stem] }));
  };

  // ── Export Mix ────────────────────────────────────────────────────────────
  const handleExportMix = async () => {
    if (!durationReady || duration <= 0) {
      alert("Load a song before exporting.");
      return;
    }
    if (isExporting) return;
    setIsExporting(true);
    try {
      const stemKeys = Object.keys(stems.current);
      const anySolo = Object.values(solos).some((s) => s);

      // Decode each stem's MP3 into an AudioBuffer via a temporary AudioContext
      const decodingCtx = new AudioContext();
      const decoded = await Promise.all(
        stemKeys.map(async (k) => {
          const src = stems.current[k].src;
          if (!src) return null;
          try {
            const resp = await authFetch(src);
            if (!resp.ok) return null;
            const ab = await resp.arrayBuffer();
            return decodingCtx.decodeAudioData(ab);
          } catch {
            return null;
          }
        }),
      );
      await decodingCtx.close();

      const validBuffers = decoded.filter(Boolean) as AudioBuffer[];
      if (validBuffers.length === 0) {
        alert("No audio data available to export.");
        return;
      }

      const maxLength = Math.max(...validBuffers.map((b) => b.length));
      const sampleRate = validBuffers[0].sampleRate;

      // Render the mix offline
      const offlineCtx = new OfflineAudioContext(2, maxLength, sampleRate);

      stemKeys.forEach((k, i) => {
        const buf = decoded[i];
        if (!buf) return;

        const vol = calculateStemGain(
          volumes[k],
          masterVol,
          Boolean(mutes[k]),
          Boolean(solos[k]),
          anySolo,
        );

        const source = offlineCtx.createBufferSource();
        source.buffer = buf;

        const gain = offlineCtx.createGain();
        gain.gain.value = vol;

        source.connect(gain);
        gain.connect(offlineCtx.destination);
        source.start(0);
      });

      const rendered = await offlineCtx.startRendering();
      const wavArrayBuffer = encodeWav(rendered);

      const blob = new Blob([wavArrayBuffer], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const trackName = nowPlaying
        ? `${nowPlaying.artist} - ${nowPlaying.title}`
        : "mix";
      a.href = url;
      a.download = `${trackName}.wav`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error("[ExportMix]", err);
      alert("Export failed. See console for details.");
    } finally {
      setIsExporting(false);
    }
  };
  // ─────────────────────────────────────────────────────────────────────────

  const updateTranspose = (delta: number) => {
    setTransposeSteps((prev) => {
      const next = Math.max(-12, Math.min(12, prev + delta));
      setTransposeEnabled(next !== 0);
      return next;
    });
  };

  // ── Scale data (derived, recomputed on every render) ──────────────────────
  const { root: _scaleRoot, type: _scaleType } = parseKey(result?.key ?? "");
  const scaleNotes = getScale(_scaleRoot, _scaleType, transposeSteps);
  // Binary search for the active chord
  let activeChordIdx = -1;
  if (result?.chords && result.chords.length > 0) {
    let low = 0;
    let high = result.chords.length - 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (result.chords[mid].time <= currentTime) {
        activeChordIdx = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
  }

  const activeChordDisplay =
    activeChordIdx !== -1
      ? transposeChord(result!.chords![activeChordIdx].chord, transposeSteps)
      : null;
  const activeChordTones: Set<string> = activeChordDisplay
    ? new Set(getChordNotes(activeChordDisplay))
    : new Set();
  const displayKey = result?.key
    ? transposeKey(result.key, transposeSteps)
    : null;

  const upcomingChords =
    result?.chords && activeChordIdx !== -1
      ? result.chords.slice(activeChordIdx + 1, activeChordIdx + 4)
      : [];

  const _scaleDegreesLabel =
    _scaleType === "major"
      ? ["I", "II", "III", "IV", "V", "VI", "VII"]
      : ["i", "ii", "♭III", "iv", "v", "♭VI", "♭VII"];
  // ─────────────────────────────────────────────────────────────────────────

  const canSeparateStems =
    !WORKSPACE_PREVIEW && nowPlaying !== null && // A song is loaded
    result?.original_path !== undefined && // We have the original path to the file on the server
    (!result?.extracted_stems ||
      Object.keys(result.extracted_stems).length === 0); // Stems haven't been separated yet

  const renderProjectRow = (p: SongProject) => (
    <div
      key={p.id}
      className="glass-panel-inner mb-1 flex justify-between"
      style={{ cursor: "pointer", padding: "6px 8px" }}
      onClick={() => loadProject(p)}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            color: "white",
            fontWeight: "bold",
            fontSize: "13px",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {p.title}
        </div>
        <div
          style={{
            color: "#aaa",
            fontSize: "11px",
          }}
        >
          {p.artist}
        </div>
      </div>
      <div className="flex gap-1 items-center ml-2">
        <select
          className="input-dark"
          style={{ fontSize: "9px", padding: "2px", width: "70px" }}
          value={p.groupId || ""}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => {
            e.stopPropagation();
            moveSongToGroup(p.id, e.target.value || null);
          }}
          title="Move to group"
        >
          <option value="">Ungrouped</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
        <button
          className="btn-icon"
          style={{ fontSize: "10px" }}
          onClick={(e) => {
            e.stopPropagation();
            editProject(p);
          }}
          title="Edit"
        >
          ✏️
        </button>
        <button
          className="btn-icon"
          style={{ fontSize: "10px", color: "#ff4444" }}
          onClick={(e) => {
            e.stopPropagation();
            deleteProject(p.id);
          }}
          title="Delete"
        >
          ❌
        </button>
      </div>
    </div>
  );

  if (!initialized) {
    return <div className="app-container" />;
  }

  if (!session) {
    return (
      <div className="app-container">
        <Landing
          onLogIn={() => {
            setAuthMode("login");
            navigate("/landing");
          }}
          onSignUp={() => {
            setAuthMode("register");
            navigate("/landing");
          }}
        />
        {authMode === "login" && (
          <LoginForm
            onSuccess={() => {
              setAuthMode("landing");
              navigate("/app");
            }}
            onSwitchToRegister={() => setAuthMode("register")}
          />
        )}
        {authMode === "register" && (
          <RegisterForm
            onSuccess={() => {
              setAuthMode("landing");
              navigate("/app");
            }}
            onSwitchToLogin={() => setAuthMode("login")}
          />
        )}
      </div>
    );
  }

  return (
    <div className="app-container">
      {/* COLUMN 1: LIBRARY */}
      {WORKSPACE_PREVIEW ? (
        <aside className="col-library">
          <div className="glass-panel">
            <h2 className="section-title">Private Preview</h2>
            <p>{STRICT_LINK_PREVIEW
              ? "Strict link test. Only the reviewed Audius recording is enabled; no other recording will be substituted."
              : "This test workspace keeps audio in a separate private bucket. The production library and link imports are not connected."}</p>
            {STRICT_LINK_PREVIEW && <p><a href={CATALOG_SAMPLE_URL} target="_blank" rel="noreferrer">Vocal Sample 37 by Enlia</a>
              {" · "}<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>
              {" · Locally separated into four modified MP3 stems."}</p>}
            <button type="button" className="btn-primary" onClick={async () => {
              localUploadRef.current?.abort();
              for (const audio of Object.values(stems.current)) {
                audio.pause();
                audio.removeAttribute("src");
              }
              setPreviewJob(null);
              setSelectingStems(false);
              setPickedStems([]);
              setSavedStems([]);
              setNowPlaying(null);
              setResult(null);
              setIsPlaying(false);
              setLoading(false);
              setImportProgress(null);
              await signOut();
              setAuthMode("landing");
              navigate("/landing");
            }}>Sign out</button>
          </div>
        </aside>
      ) : (
      <div className={`library-shell ${showLibrary ? "" : "is-collapsed"}`}>
        <button
          className="library-toggle-btn"
          onClick={() => setShowLibrary((prev) => !prev)}
          aria-label={showLibrary ? "Hide library panel" : "Show library panel"}
          title={showLibrary ? "Hide library" : "Show library"}
        >
          {showLibrary ? "◀" : "▶"}
        </button>
        <div className={`col-library ${showLibrary ? "" : "is-collapsed"}`}>
          <div className="glass-panel" style={{ flex: 1 }}>
            <div className="panel-header">
              <span className="section-title" style={{ margin: 0 }}>
                LIBRARY
              </span>
              <div className="flex gap-1">
                <button
                  className="btn-icon"
                  title="Logout"
                  onClick={async () => {
                    await signOut();
                    setAuthMode("landing");
                    navigate("/landing");
                  }}
                >
                  🚪
                </button>
                <button
                  className="btn-icon"
                  title="New Group"
                  onClick={() => setShowNewGroupInput(true)}
                >
                  📁+
                </button>
                <button
                  className="btn-icon"
                  title={
                    nowPlaying
                      ? "Rescan orphaned stems"
                      : "No song loaded — load a song first"
                  }
                  disabled={!nowPlaying}
                  onClick={async () => {
                    if (!nowPlaying) {
                      alert(
                        "No song loaded. Please load a song before rescanning.",
                      );
                      return;
                    }
                    try {
                      const resp = await authFetch(
                        `${API_URL}/api/library/rescan-stems`,
                        { method: "POST" },
                      );
                      const data = await resp.json();
                      console.log("[Rescan] raw API response:", data);

                      if (!resp.ok) {
                        alert(
                          `Rescan failed: ${data.message ?? `HTTP ${resp.status}`}`,
                        );
                        return;
                      }

                      const { added, total } = data as {
                        added: number;
                        total: number;
                      };
                      if (added > 0) fetchLibrary();
                      alert(
                        added === 0
                          ? `Rescan complete — no new stems found (${total} total in library)`
                          : `Rescan: ${added} new stem${added !== 1 ? "s" : ""} added (${total} total)`,
                      );
                    } catch (e: any) {
                      alert("Rescan failed: " + e.message);
                    }
                  }}
                >
                  🔍
                </button>
                <button
                  className="btn-icon"
                  title="Refresh library"
                  onClick={fetchLibrary}
                >
                  ⟳
                </button>
              </div>
            </div>
            <input
              type="text"
              className="input-dark mb-2"
              placeholder="Search..."
            />
            <div className="flex gap-1 mb-2">
              <select className="input-dark">
                <option>Latest</option>
                <option>A-Z</option>
              </select>
            </div>

            {showNewGroupInput && (
              <div className="mb-2 flex gap-1">
                <input
                  className="input-dark"
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  placeholder="Group name..."
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter") createGroup(newGroupName);
                    if (e.key === "Escape") setShowNewGroupInput(false);
                  }}
                />
                <button
                  className="btn-primary"
                  onClick={() => createGroup(newGroupName)}
                >
                  Add
                </button>
                <button
                  className="btn-icon"
                  onClick={() => setShowNewGroupInput(false)}
                >
                  ✕
                </button>
              </div>
            )}

            {(projectError || groupError) && (
              <div role="alert">
                {projectError && <p>Could not load projects.</p>}
                {groupError && <p>Could not load groups.</p>}
                <button className="btn-primary" onClick={fetchLibrary}>Try again</button>
              </div>
            )}
            {libraryPending && !projectsLoaded && <p role="status">Loading library…</p>}
            <div style={{ overflowY: "auto", flex: 1, paddingRight: "5px" }}>
              {/* GROUPS */}
              {groups.map((group) => {
                const groupSongs = projects.filter(
                  (p) => p.groupId === group.id,
                );
                const isCollapsed = collapsedGroups[group.id];
                return (
                  <div key={group.id} className="mb-2">
                    <div
                      className="flex items-center justify-between glass-panel-inner p-1 mb-1"
                      style={{
                        background: "rgba(255,255,255,0.05)",
                        cursor: "pointer",
                        border: "1px solid rgba(255,255,255,0.1)",
                      }}
                      onClick={() =>
                        setCollapsedGroups((prev) => ({
                          ...prev,
                          [group.id]: !prev[group.id],
                        }))
                      }
                    >
                      <div className="flex items-center gap-1">
                        <span style={{ fontSize: "10px", width: "12px" }}>
                          {isCollapsed ? "▶" : "▼"}
                        </span>
                        <span style={{ fontSize: "12px", fontWeight: "bold" }}>
                          📁 {group.name}
                        </span>
                        <span style={{ fontSize: "10px", color: "#666" }}>
                          ({groupSongs.length})
                        </span>
                      </div>
                      <button
                        className="btn-icon"
                        style={{ fontSize: "10px", color: "#ff4444" }}
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteGroupEntity(group.id);
                        }}
                        title="Delete group"
                      >
                        ❌
                      </button>
                    </div>
                    {!isCollapsed && (
                      <div
                        style={{
                          marginLeft: "12px",
                          borderLeft: "1px solid rgba(255,255,255,0.1)",
                          paddingLeft: "4px",
                        }}
                      >
                        {groupSongs.map((p) => renderProjectRow(p))}
                        {groupSongs.length === 0 && (
                          <div
                            style={{
                              fontSize: "10px",
                              color: "#555",
                              padding: "4px",
                            }}
                          >
                            Empty
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* UNGROUPED SONGS */}
              {projects
                .filter((p) => !p.groupId || !groups.some((group) => group.id === p.groupId))
                .map((p) => renderProjectRow(p))}

              {projectsLoaded && !projectError && !libraryPending && projects.length === 0 && (
                <div
                  style={{
                    color: "#aaa",
                    fontSize: "11px",
                    textAlign: "center",
                    marginTop: "10px",
                  }}
                >
                  Library is empty
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      )}

      {/* COLUMN 2: ANALYSIS & VISUALIZATION */}
      <div className="col-analysis">
        <div className="tabs">
          <button
            className={`tab-button ${activeTab === "chord" ? "active" : ""}`}
            onClick={() => setActiveTab("chord")}
          >
            CHORDS
          </button>
          <button
            className={`tab-button ${activeTab === "scale" ? "active" : ""}`}
            onClick={() => setActiveTab("scale")}
          >
            SCALE
          </button>
        </div>

        <div className="tab-content">
          <div className="flex flex-col gap-2" style={{ flex: 1 }}>
            {activeTab === "chord" && (
              <div className="flex flex-col" style={{ flex: 1, gap: 8 }}>
                <div
                  className="glass-panel-inner text-center"
                  style={{ padding: "8px 10px" }}
                >
                  <div
                    style={{
                      fontSize: "10px",
                      color: "#888",
                      letterSpacing: "2px",
                      marginBottom: 4,
                    }}
                  >
                    ACTIVE CHORD
                  </div>
                  {activeChordDisplay ? (
                    <div
                      style={{
                        fontSize: "20px",
                        fontWeight: "bold",
                        color: "var(--neon-yellow)",
                      }}
                    >
                      {activeChordDisplay}
                    </div>
                  ) : (
                    <div
                      style={{
                        fontSize: 40,
                        fontWeight: "bold",
                        color: "var(--neon-yellow)",
                      }}
                    >
                      {result?.key ?? "—"}
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeTab === "scale" && (
              <div className="flex flex-col" style={{ flex: 1, gap: 8 }}>
                {/* Scale name header */}
                <div
                  className="glass-panel-inner text-center"
                  style={{ padding: "8px 10px" }}
                >
                  <div
                    style={{
                      fontSize: "10px",
                      color: "#888",
                      letterSpacing: "2px",
                      marginBottom: 4,
                    }}
                  >
                    SCALE
                  </div>
                  {displayKey ? (
                    <div
                      style={{
                        fontSize: "20px",
                        fontWeight: "bold",
                        color: "var(--neon-cyan)",
                        letterSpacing: "1px",
                      }}
                    >
                      {displayKey}
                    </div>
                  ) : (
                    <div style={{ fontSize: "13px", color: "#555" }}>
                      Waiting for analysis…
                    </div>
                  )}
                  {displayKey && (
                    <div
                      style={{
                        fontSize: "10px",
                        color: "#666",
                        marginTop: 2,
                      }}
                    >
                      {_scaleType === "major" ? "Major" : "Natural Minor"}
                    </div>
                  )}
                </div>

                {/* Note chips */}
                {scaleNotes.length > 0 ? (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(7, 1fr)",
                      gap: 4,
                    }}
                  >
                    {scaleNotes.map((note, i) => {
                      const isChordTone = activeChordTones.has(note);
                      return (
                        <div
                          key={i}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "center",
                            gap: 2,
                            background: isChordTone
                              ? "rgba(0,240,255,0.16)"
                              : "rgba(255,255,255,0.04)",
                            border: `1px solid ${
                              isChordTone
                                ? "var(--neon-cyan)"
                                : "rgba(255,255,255,0.09)"
                            }`,
                            borderRadius: 6,
                            padding: "7px 2px 5px",
                            transition: "all 0.2s ease",
                            boxShadow: isChordTone
                              ? "0 0 8px rgba(0,240,255,0.3)"
                              : "none",
                          }}
                        >
                          <span
                            style={{
                              fontSize: "12px",
                              fontWeight: "bold",
                              color: isChordTone ? "var(--neon-cyan)" : "#ccc",
                              lineHeight: 1,
                            }}
                          >
                            {note}
                          </span>
                          <span
                            style={{
                              fontSize: "9px",
                              color: isChordTone
                                ? "rgba(0,240,255,0.6)"
                                : "#444",
                              fontStyle: "italic",
                              lineHeight: 1,
                            }}
                          >
                            {_scaleDegreesLabel[i]}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div
                    style={{
                      fontSize: "13px",
                      color: "#555",
                      textAlign: "center",
                    }}
                  >
                    {result?.key ? "Unknown scale" : "Waiting for analysis…"}
                  </div>
                )}

                {/* Active chord tones */}
                {activeChordDisplay && (
                  <div className="flex flex-col gap-2">
                    <div
                      className="glass-panel-inner text-center"
                      style={{ padding: "6px 8px" }}
                    >
                      <div
                        style={{
                          fontSize: "10px",
                          color: "#888",
                          letterSpacing: "1px",
                          marginBottom: 3,
                        }}
                      >
                        ACTIVE CHORD
                      </div>
                      <div
                        style={{
                          fontSize: "20px",
                          fontWeight: "bold",
                          color: "var(--neon-yellow)",
                        }}
                      >
                        {activeChordDisplay}
                      </div>
                      <div
                        style={{
                          fontSize: "11px",
                          color: "var(--neon-cyan)",
                          marginTop: 3,
                          letterSpacing: "1px",
                        }}
                      >
                        {[...activeChordTones].join(" · ")}
                      </div>
                    </div>

                    {/* Upcoming row (harmonized) */}
                    {upcomingChords.length > 0 && (
                      <div
                        className="flex items-center justify-center gap-3 px-2 py-1"
                        style={{ opacity: 0.8 }}
                      >
                        {upcomingChords.map((ch, i) => (
                          <div
                            key={i}
                            style={{
                              fontSize: "13px",
                              color: "white",
                              fontWeight: "600",
                            }}
                          >
                            {transposeChord(ch.chord, transposeSteps)}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Footer */}
                {transposeSteps !== 0 && (
                  <div
                    style={{
                      fontSize: "10px",
                      color: "#555",
                      textAlign: "center",
                    }}
                  >
                    Transposed {transposeSteps > 0 ? "+" : ""}
                    {transposeSteps} semitone
                    {Math.abs(transposeSteps) !== 1 ? "s" : ""}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* COLUMN 3: MAIN WORKSTATION */}
      <div className="col-main">
        {/* ── Main header row ── */}
        <div
          className="flex justify-between items-center"
          style={{ padding: "0 10px" }}
        >
          <h1 className="neon-text-gradient m-0" style={{ fontSize: "24px" }}>
            AI MUSIC WORKSTATION
          </h1>
          <div className="flex items-center gap-2">
            <span
              style={{ fontSize: "10px", fontWeight: "bold", color: "#888" }}
            >
              MASTER VOL
            </span>
            <input
              type="range"
              min="1"
              max="100"
              value={masterVol}
              onChange={(e) => setMasterVol(Number(e.target.value))}
              style={{ width: "80px" }}
            />
            <VolumeInput value={masterVol} onChange={setMasterVol} />
          </div>
        </div>

        {error && (
          <div
            role="alert"
            style={{
              background: "rgba(255,0,0,0.1)",
              color: "#ff4444",
              padding: "10px",
              margin: "10px 0",
            }}
          >
            ⚠️ {error}
          </div>
        )}

        {canResumeImport && (
          <button className="btn-primary" disabled={loading} onClick={() => handleYoutubeImport(true)}>
            Resume import status
          </button>
        )}

        {/* Import Section — collapses to Now Playing bar when a song is loaded */}
        {nowPlaying && !loading && !isStructureLoading ? (
          <div
            className="glass-panel"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "8px 14px",
            }}
          >
            <div>
              <div
                style={{
                  color: "var(--neon-cyan)",
                  fontSize: 11,
                  fontWeight: "bold",
                  letterSpacing: 1,
                }}
              >
                NOW PLAYING
              </div>
              <div style={{ color: "#fff", fontWeight: "bold", fontSize: 14 }}>
                {nowPlaying.title}
              </div>
              <div style={{ color: "#aaa", fontSize: 11 }}>
                {nowPlaying.artist}
              </div>
            </div>
            <button
              className="btn-icon"
              style={{ fontSize: 11, color: "#aaa", whiteSpace: "nowrap" }}
              onClick={() => {
                localUploadRef.current?.abort();
                if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
                localAudioUrlRef.current = null;
                for (const audio of Object.values(stems.current)) {
                  audio.pause();
                  audio.removeAttribute("src");
                }
                setIsPlaying(false);
                setDurationReady(false);
                setNowPlaying(null);
                setCurrentProjectId(null);
                setResult(null);
                setStructure(null);
                setUrlInput("");
              }}
            >
              ✕ Import new
            </button>
          </div>
        ) : (
          <div className="glass-panel">
            {importProgress ? (
              /* Live progress bar while importing */
              <div style={{ padding: "8px 0" }}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    marginBottom: 6,
                  }}
                >
                  <span
                    style={{
                      fontSize: 12,
                      color: "var(--neon-cyan)",
                      fontWeight: "bold",
                    }}
                  >
                    {importProgress.stage}
                  </span>
                  <span style={{ fontSize: 12, color: "#aaa" }}>
                    {importProgress.progress}%
                  </span>
                </div>
                <div
                  style={{
                    background: "rgba(255,255,255,0.08)",
                    borderRadius: 4,
                    height: 8,
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      height: "100%",
                      width: `${importProgress.progress}%`,
                      background:
                        "linear-gradient(90deg, var(--neon-cyan), var(--neon-magenta))",
                      borderRadius: 4,
                      transition: "width 0.6s ease",
                    }}
                  />
                </div>
                {/* No Demucs message for quick analysis */}
              </div>
            ) : (
              STRICT_LINK_PREVIEW ? (
                <form aria-label="Strict link import" onSubmit={(event) => {
                  event.preventDefault();
                  void handleCatalogImport();
                }}>
                  <label htmlFor="exact-preview-link">Paste music link</label>
                  <input id="exact-preview-link" className="input-dark" type="url" required maxLength={512}
                    value={urlInput} onChange={(event) => setUrlInput(event.target.value)} />
                  <button type="submit" className="btn-primary" disabled={loading || selectingStems}>Verify and import original</button>
                  <button type="button" className="btn-icon" disabled={loading}
                    onClick={() => setUrlInput(CATALOG_SAMPLE_URL)}>Use approved Audius sample</button>
                  <p>No exact match means no import. This build only has one approved Audius recording.</p>
                </form>
              ) : <>
                {WORKSPACE_PREVIEW ? (
                  <div className="mb-2">
                    <label htmlFor="preview-mode">Analysis mode</label>
                    <select id="preview-mode" className="input-dark" value={previewMode}
                      onChange={(e) => setPreviewMode(e.target.value === "stems" ? "stems" : "quick")}>
                      <option value="quick">Quick analysis</option>
                      <option value="stems">Quick analysis + four stems</option>
                    </select>
                    <p>Use a test file you own, up to 20 MiB. It stays in the isolated private Preview project.</p>
                  </div>
                ) : (
                <div className="flex gap-2 mb-2">
                  <input
                    type="text"
                    className="input-dark"
                    placeholder="Paste YouTube or Spotify Link here..."
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                    onKeyDown={(e) =>
                      e.key === "Enter" && handleYoutubeImport()
                    }
                  />
                  <button
                    className="btn-accent"
                    style={{
                      background: "rgba(255,0,0,0.1)",
                      color: "#ff4444",
                      borderColor: "#ff4444",
                    }}
                    onClick={() => handleYoutubeImport()}
                    disabled={loading}
                  >
                    ⬇ DOWNLOAD
                  </button>
                </div>
                )}
                <input
                  type="file"
                  accept="audio/*"
                  ref={fileInputRef}
                  onChange={handleFileSelect}
                  style={{ display: "none" }}
                />
                <button
                  className="btn-primary"
                  style={{ padding: "12px", width: "100%" }}
                  onClick={triggerFileInput}
                  title="Upload audio to the configured analysis server; the original plays locally."
                  disabled={loading}
                >
                  {loading
                    ? "⚡ ANALYZING WITH AI..."
                    : "📂 OPEN LOCAL AUDIO FILE"}
                </button>
              </>
            )}
          </div>
        )}

        {WORKSPACE_PREVIEW && previewJob && previewJob.owner === accountId && (
          <div className="flex gap-2" role="group" aria-label="Private preview playback">
            <button type="button" className="btn-primary" onClick={playStoredPreviewOriginal}>Load private original</button>
            {(STRICT_LINK_PREVIEW ? savedStems.length > 0 : previewMode === "stems") && (
              <button type="button" className="btn-primary" onClick={refreshPreviewStems}>Load private stems</button>
            )}
          </div>
        )}
        {STRICT_LINK_PREVIEW && previewJob && previewJob.owner === accountId && (
          <OptionalStemSelection
            pickedStems={pickedStems}
            savedStems={savedStems}
            selectingStems={selectingStems}
            onToggle={(name, checked) => {
              setPickedStems(current => checked ? [...current,name] : current.filter(item => item !== name));
            }}
            onApply={() => void updateCatalogStems()}
          />
        )}
        {result && nowPlaying?.artist === "Local Upload" && !currentProjectId && (
          <p role="status">Quick analysis complete. Not saved to your library.</p>
        )}
        {result?.original_path && nowPlaying && (
          <div className="flex gap-2">
            <button type="button" className="btn-primary" disabled={isLyricsLoading}
              onClick={() => fetchLyricsAsync(result.original_path!, currentProjectId)}>
              Transcribe lyrics
            </button>
            <button type="button" className="btn-primary" disabled={isStructureLoading || !durationReady}
              onClick={() => fetchStructureAsync({ title: nowPlaying.title, artist: nowPlaying.artist,
                duration, filePath: result.original_path })}>
              Analyze structure
            </button>
          </div>
        )}

        {/* Analysis Data (Tempo, Key, Transpose, Metronome) */}
        <div className="flex gap-2">
          <div
            className="glass-panel flex-col items-center justify-center"
            style={{ flex: 1 }}
          >
            <span className="section-title">TEMPO</span>
            <div className="analysis-value-row">
              <span
                className="highlight-cyan"
                style={{ fontSize: "40px", fontWeight: "bold" }}
              >
                {result?.bpm ? Math.round(result.bpm) : "—"}
              </span>
              {renderSourceBadge(result?.bpmSource)}
            </div>
          </div>
          <div
            className="glass-panel flex-col items-center justify-center"
            style={{ flex: 1 }}
          >
            <span className="section-title">TIME SIG</span>
            <div className="analysis-value-row">
              <span
                className="highlight-cyan"
                style={{ fontSize: "40px", fontWeight: "bold" }}
              >
                {result?.time_signature ? `${result.time_signature}/4` : "—"}
              </span>
              {renderSourceBadge(result?.timeSigSource)}
            </div>
          </div>
          <div
            className="glass-panel flex-col items-center justify-center"
            style={{ flex: 1 }}
          >
            <span className="section-title">KEY</span>
            <div className="analysis-value-row">
              <span
                className="highlight-cyan"
                style={{ fontSize: "40px", fontWeight: "bold" }}
              >
                {result?.key ? transposeKey(result.key, transposeSteps) : "—"}
              </span>
              {renderSourceBadge(result?.keySource)}
            </div>
          </div>
        </div>

        {/* Transpose & Transport Controls */}
        <div className="glass-panel flex flex-col items-center gap-3">
          {/* Transpose row */}
          <div className="flex items-center gap-2">
            <span
              style={{ fontSize: "10px", fontWeight: "bold", color: "#888" }}
            >
              TRANSPOSE
            </span>
            <button
              className={`btn-icon ${transposeEnabled ? "active" : ""}`}
              onClick={() => updateTranspose(-1)}
              data-testid="transpose-toggle-minus"
            >
              −
            </button>
            <span
              style={{
                fontSize: "16px",
                fontWeight: "bold",
                color: "var(--neon-cyan)",
                minWidth: "28px",
                textAlign: "center",
              }}
            >
              {transposeSteps}
            </span>
            <button
              className={`btn-icon ${transposeEnabled ? "active" : ""}`}
              onClick={() => updateTranspose(1)}
              data-testid="transpose-toggle-plus"
            >
              +
            </button>
          </div>
          {/* Count In / Metro / Repeat — symmetrically centred below transpose */}
          <div className="flex items-center gap-3">
            <button
              className="toggle-btn transport-toggle-btn"
              data-active={countInEnabled ? "true" : "false"}
              onClick={() => setCountInEnabled(!countInEnabled)}
            >
              ⏱ Count In
            </button>
            <button
              className="toggle-btn transport-toggle-btn"
              data-active={metronomeEnabled ? "true" : "false"}
              onClick={() => setMetronomeEnabled(!metronomeEnabled)}
              data-testid="metro-toggle"
            >
              🥁 Metro
            </button>
          </div>
        </div>

        {/* LYRICS PANEL IN THE MIDDLE */}
        <div
          className="glass-panel"
          style={{ flex: 1, display: "flex", flexDirection: "column" }}
        >
          <div className="panel-header">
            <span className="section-title" style={{ margin: 0 }}>
              LYRICS
            </span>
            <button
              className="btn-fold"
              onClick={() => setShowLyrics(!showLyrics)}
              title={showLyrics ? "Collapse panel" : "Expand panel"}
            >
              {showLyrics ? "▲" : "▼"}
            </button>
          </div>
          <div
            className={`panel-content-collapsible ${showLyrics ? "" : "is-folded"}`}
            style={{ flex: 1, display: "flex", flexDirection: "column" }}
          >
            <div
              ref={lyricsScrollRef}
              onScroll={handleManualScroll}
              className="lyrics-container"
              style={{ flex: 1, paddingRight: "5px" }}
            >
              {result?.lyrics && result.lyrics.length > 0 ? (
                result.lyrics.map((seg, idx) => (
                  <p
                    key={idx}
                    className={`lyric-line ${currentTime >= seg.start && currentTime <= seg.end ? "active" : ""}`}
                    onClick={() => jumpToTime(seg.start)}
                  >
                    <span className="lyric-timestamp">
                      [{seg.start.toFixed(1)}s]
                    </span>
                    {seg.text}
                  </p>
                ))
              ) : (
                <div
                  style={{
                    fontSize: "12px",
                    color: lyricsError ? "#ff4444" : "#555",
                    textAlign: "center",
                    marginTop: "20px",
                  }}
                >
                  {lyricsError 
                    ? lyricsError 
                    : isLyricsLoading 
                        ? "Transcribing lyrics with Whisper..." 
                        : "No lyrics data"}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Mixer */}
        <div className="glass-panel" style={{ paddingBottom: "4px" }}>
          <div className="panel-header">
            <span className="section-title" style={{ margin: 0 }}>
              STEM MIXER
            </span>
            {canSeparateStems && (
              <button
                className="btn-primary"
                onClick={() => {
                  setSelectedStems(["vocals", "drums", "bass", "other"]);
                  setShowSeparateStemsModal(true);
                }}
                disabled={isSeparatingStems || loading}
                title={
                  isSeparatingStems ? "Separating stems..." : "Separate Stems"
                }
                style={{ padding: "4px 10px", fontSize: "10px" }}
              >
                {isSeparatingStems ? "Separating..." : "Separate Stems"}
              </button>
            )}
            <button
              className="btn-fold"
              onClick={() => setShowStemMixer(!showStemMixer)}
              title={showStemMixer ? "Collapse panel" : "Expand panel"}
            >
              {showStemMixer ? "▲" : "▼"}
            </button>
          </div>
          <div
            className={`panel-content-collapsible ${showStemMixer ? "" : "is-folded"}`}
          >
            {/* The original track preview is now handled by the global transport (routed through drums) */}

            <div className="mixer-grid">
              {result?.extracted_stems &&
              Object.keys(result.extracted_stems).length > 0 ? (
                Object.keys(result.extracted_stems).filter(s => s !== "original" && Object.hasOwn(stems.current, s)).map((stem) => (
                  <div key={stem} className="mixer-channel">
                    <span
                      style={{
                        fontSize: "11px",
                        fontWeight: "bold",
                        color: "#888",
                      }}
                    >
                      {stem.toUpperCase()}
                    </span>
                    <div className="vertical-slider-container">
                      <input
                        type="range"
                        className="vertical-slider"
                        min="1"
                        max="100"
                        value={volumes[stem] ?? 80}
                        onChange={(e) =>
                          setMixerVolume(stem, Number(e.target.value))
                        }
                      />
                    </div>
                    <VolumeInput
                      value={volumes[stem] ?? 80}
                      onChange={(val) => setMixerVolume(stem, val)}
                    />
                    <div className="flex gap-1">
                      <button
                        className={`toggle-btn toggle-mute ${mutes[stem] ? "active" : ""}`}
                        onClick={() => toggleMute(stem)}
                      >
                        M
                      </button>
                      <button
                        className={`toggle-btn toggle-solo ${solos[stem] ? "active" : ""}`}
                        onClick={() => toggleSolo(stem)}
                      >
                        S
                      </button>
                    </div>
                  </div>
                ))
              ) : nowPlaying &&
                !result?.extracted_stems &&
                result?.original_path ? (
                // If a song is loaded and stems not separated yet, show a placeholder for the original track
                <div key="original" className="mixer-channel">
                  <span
                    style={{
                      fontSize: "11px",
                      fontWeight: "bold",
                      color: "#888",
                    }}
                  >
                    ORIGINAL
                  </span>
                  <div className="vertical-slider-container">
                    <input
                      type="range"
                      className="vertical-slider"
                      min="1"
                      max="100"
                      value={volumes["original"] ?? 80}
                      onChange={(e) =>
                        setMixerVolume("original", Number(e.target.value))
                      }
                    />
                  </div>
                  <VolumeInput
                    value={volumes["original"] ?? 80}
                    onChange={(val) => setMixerVolume("original", val)}
                  />
                  <div className="flex gap-1">
                    <button
                      className={`toggle-btn toggle-mute ${mutes["original"] ? "active" : ""}`}
                      onClick={() => toggleMute("original")}
                    >
                      M
                    </button>
                    <button
                      className={`toggle-btn toggle-solo ${solos["original"] ? "active" : ""}`}
                      onClick={() => toggleSolo("original")}
                    >
                      S
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  style={{
                    fontSize: "12px",
                    color: "#555",
                    textAlign: "center",
                    padding: "20px",
                  }}
                >
                  No stems loaded. Import a song to get started.
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Transport */}
        <div className="glass-panel" style={{ marginTop: "auto" }}>
          <div className="flex items-center gap-2 mb-2">
            <span style={{ fontSize: "12px", color: "#888", width: "40px" }}>
              {formatTime(currentTime)}
            </span>
            <input
              type="range"
              className="timeline-slider"
              data-testid="timeline-slider"
              min="0"
              max={durationReady ? duration : 0}
              value={isDragging ? sliderTime : currentTime}
              onMouseDown={() => setIsDragging(true)}
              onMouseUp={() => setIsDragging(false)}
              onMouseLeave={() => setIsDragging(false)}
              onChange={(e) => {
                const newTime = Number(e.target.value);
                setSliderTime(newTime);
                jumpToTime(newTime);
              }}
              onTouchStart={() => setIsDragging(true)}
              onTouchEnd={() => setIsDragging(false)}
            />
            <span
              style={{
                fontSize: "12px",
                color: "#888",
                width: "40px",
                textAlign: "right",
              }}
            >
              {durationReady ? formatTime(duration) : "--:--"}
            </span>
          </div>
          <div className="flex justify-center items-center gap-2">
            <button
              className={`btn-icon${repeatEnabled ? " active" : ""}`}
              style={{ fontSize: "20px" }}
              title="Loop / Repeat"
              onClick={() => setRepeatEnabled(!repeatEnabled)}
            >
              🔁
            </button>
            <button
              className="btn-icon"
              style={{ fontSize: "24px" }}
              onClick={() => seekTime(-10)}
            >
              «
            </button>
            <button
              className="btn-icon"
              style={{ fontSize: "16px", color: "#ff4444" }}
              onClick={skipToStart}
            >
              ⏮
            </button>
            <button
              className="btn-accent"
              style={{
                width: "60px",
                height: "60px",
                borderRadius: "50%",
                fontSize: "24px",
                padding: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
              onClick={handlePlayPause}
            >
              {isPlaying ? "⏸" : "▶"}
            </button>
            <button
              className="btn-icon"
              style={{ fontSize: "24px" }}
              onClick={() => seekTime(10)}
            >
              »
            </button>
            <button
              className="btn-primary ml-4"
              onClick={handleExportMix}
              disabled={isExporting || !durationReady}
              title={
                !durationReady ? "Load a song first" : "Export stems as WAV mix"
              }
              style={{
                opacity: isExporting || !durationReady ? 0.6 : 1,
                cursor: isExporting
                  ? "wait"
                  : !durationReady
                    ? "not-allowed"
                    : "pointer",
                minWidth: "120px",
              }}
            >
              {isExporting ? "⏳ Exporting…" : "💾 EXPORT MIX"}
            </button>
          </div>
        </div>
      </div>

      {/* COLUMN 4: SECTIONS */}
      <div className="col-sections">
        <SongStructurePanel
          structure={structure}
          isStructureLoading={isStructureLoading}
          onJumpToTime={jumpToTime}
          onSaveSections={saveStructureSections}
          isFolded={!showStructure}
          onToggleFold={() => setShowStructure(!showStructure)}
        />
      </div>
      <SpeedInsights />

      {/* Separate Stems Modal */}
      {showSeparateStemsModal && (
        <div className="modal-overlay">
          <div
            className="modal-content glass-panel"
            style={{ minWidth: "400px" }}
          >
            <h2 className="text-xl font-bold mb-4 neon-text-gradient">
              Separate Stems
            </h2>
            <p className="mb-4 text-sm text-gray-400">
              Vocals, drums, bass and other use the four-stem model.
              Select guitar or piano to use the six-stem model instead.
            </p>
            <div className="flex flex-wrap gap-2 mb-6">
              {DEFAULT_STEMS.map((stem) => (
                <label key={stem} className="flex items-center space-x-2">
                  <input
                    type="checkbox"
                    checked={selectedStems.includes(stem)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedStems((prev) => [...prev, stem]);
                      } else {
                        setSelectedStems((prev) =>
                          prev.filter((s) => s !== stem),
                        );
                      }
                    }}
                    className="form-checkbox h-4 w-4 text-cyan-600 transition duration-150 ease-in-out"
                  />
                  <span className="text-gray-200 capitalize">{stem}</span>
                </label>
              ))}
            </div>

            {isSeparatingStems && (
              <div className="w-full bg-gray-700 rounded-full h-2.5 mb-4">
                <div
                  className="bg-cyan-600 h-2.5 rounded-full"
                  style={{ width: `${separateStemsProgress}%` }}
                ></div>
              </div>
            )}

            <div className="flex justify-end gap-3">
              <button
                className="btn-secondary"
                onClick={() => {
                  setShowSeparateStemsModal(false);
                  setSelectedStems([]);
                }}
                disabled={isSeparatingStems}
              >
                Cancel
              </button>
              <button
                className="btn-primary"
                onClick={handleSeparateStems}
                disabled={selectedStems.length === 0 || isSeparatingStems}
              >
                {isSeparatingStems ? "Separating..." : "Separate"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
