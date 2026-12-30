import React from "react";
import { deployment } from "./lib/deployment";
import { createPitchBus } from "./lib/pitch";
import { exportChannels, renderExportMix } from "./lib/exportMix";
import { SpeedInsights } from "@vercel/speed-insights/react";
import "./index.css";
import { supabase } from "./lib/supabaseClient";
import { LoginForm } from "./components/LoginForm";
import { RegisterForm } from "./components/RegisterForm";
import { Landing } from "./Landing";
import { LyricsPanel, formatTimestamp } from "./components/LyricsPanel";
import { OptionalStemSelection } from "./components/OptionalStemSelection";
import { useAuthStore } from "./store/authStore";
import { WORKSPACE_PREVIEW, STRICT_LINK_PREVIEW, CATALOG_SAMPLE_URL, runCatalogPreview,
  runWorkspacePreview, readPreviewStatus, selectPreviewStems, type PreviewStem, type PreviewStatus, type WorkspaceMode } from "./lib/workspacePreview";
import { PreviewLibrary } from "./components/PreviewLibrary";
import { PREVIEW_LIBRARY, listPreviewLibrary, ensurePreviewLibrary, patchPreviewLibrary, removePreviewLibrary, type PreviewLibraryEntry } from "./lib/workspacePreview";
import { useLibrary } from "./lib/useLibrary";
import { activeChannels, alignChannels, playChannels, setSpeed } from "./lib/transport";
import { runAnalysisJob } from "./lib/pollJob";
import { applyLiveStemGain, calculateStemGain } from "./mixerGain";
import {
  buildSavedProjectState,
  isValidDuration,
  loadAudioMetadata,
  selectProjectAudioSource,
  type AnalysisSource,
  type SongProject,
} from "./projectLoading";

type LyricSegment = { start: number; end: number; text: string };
type ChordEntry = { time: number; chord: string };
type Section = { label: string; start: number; end: number };

const DEFAULT_STEMS = ["vocals", "drums", "bass", "guitar", "piano", "other"];

type Estimate = "skipped" | "estimated" | "unavailable";
type AnalysisResult = {
  analysis_status?: { bpm: Estimate; key: Estimate; chords: Estimate };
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

const parseTimeInput = (value: string) => {
  const match = value.trim().match(/^(\d+):([0-5]\d(?:\.\d{1,3})?)$/);
  if (!match) return null;
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  return minutes * 60 + seconds;
};

const toEditableSections = (sections: Section[]) =>
  sections.map((sec, idx) => ({
    id: `${sec.label}-${sec.start}-${sec.end}-${idx}`,
    label: sec.label,
    start: formatTimestamp(sec.start),
    end: formatTimestamp(sec.end),
  }));

const validateStructureEdits = (sections: EditableSection[], duration: number) => {
  if (sections.length > 128) return {error:"At most 128 sections can be saved."};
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
      return { error: `Invalid time for "${sec.label}". Use MM:SS or MM:SS.mmm.` };
    }
    if (sec.start < 0 || sec.end <= sec.start || sec.end > duration + 0.001 || sec.label.length > 100) {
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
    sections: sorted.map((sec) => ({
      label: sec.label,
      start: sec.start ?? 0,
      end: sec.end ?? 0,
    })),
  };
};

type SongStructurePanelProps = {
  canSave: boolean;
  duration: number;
  onDirtyChange: (dirty: boolean) => void;
  structure: StructureResult | null;
  isStructureLoading: boolean;
  onJumpToTime: (time: number) => void;
  onSaveSections: (sections: Section[]) => Promise<void>;
  isFolded: boolean;
  onToggleFold: () => void;
};

function SongStructurePanel({
  canSave, duration, onDirtyChange,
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
  const [dirty, setDirty] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  const savingRef = React.useRef(false);
  const saveRef = React.useRef(onSaveSections);
  React.useEffect(() => { saveRef.current = onSaveSections; }, [onSaveSections]);
  const markDirty = () => { setDirty(true); onDirtyChange(true); setSaved(false); setEditError(null); };
  React.useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  React.useEffect(() => {
    if (!isEditing) {
      setDraftSections(toEditableSections(structure?.sections ?? []));
    }
  }, [structure, isEditing]);

  const toggleEdit = () => {
    if (isEditing) {
      if (dirty) void handleSave(true); else setIsEditing(false);
    } else {
      if (!canSave || isStructureLoading) return;
      setSaved(false);
      setIsEditing(true);
      setEditError(null);
      setDraftSections(toEditableSections(structure?.sections ?? []));
    }
  };

  const updateDraft = (index: number, patch: Partial<EditableSection>) => {
    if (savingRef.current) return;
    markDirty();
    setDraftSections((prev) =>
      prev.map((sec, idx) => (idx === index ? { ...sec, ...patch } : sec)),
    );
  };

  const handleDelete = (index: number) => {
    if (savingRef.current) return;
    markDirty();
    setDraftSections((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleAddSection = () => {
    if (savingRef.current) return;
    if (draftSections.length >= 128) { setEditError("At most 128 sections can be saved."); return; }
    const lastEnd = draftSections.reduce((max, section) => Math.max(max, parseTimeInput(section.end) ?? 0), 0);
    if (lastEnd >= duration) { setEditError("No unused space after the last section. Edit an earlier section first."); return; }
    markDirty();
    setDraftSections(previous => [...previous, {
      id: `new-${crypto.randomUUID()}`, label: `Section ${previous.length + 1}`,
      start:formatTimestamp(lastEnd), end:formatTimestamp(Math.min(duration,lastEnd+10)),
    }]);
  };

  const handleSave = React.useCallback(async (done = false) => {
    if (!dirty || savingRef.current || !canSave) return;
    setEditError(null);
    const validation = validateStructureEdits(draftSections, duration);
    if (!validation.sections) {
      setEditError(validation.error ?? "Invalid structure data.");
      return;
    }
    savingRef.current = true;
    setIsSaving(true);
    try {
      await saveRef.current(validation.sections);
      setDirty(false);
      onDirtyChange(false);
      setSaved(true);
      if (done) setIsEditing(false);
    } catch (e) {
      setEditError(e instanceof Error ? e.message : "Could not save your edits. Retry or discard.");
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }, [dirty, canSave, draftSections, duration, onDirtyChange]);

  React.useEffect(() => {
    if (!isEditing || !dirty || editError || isSaving) return;
    const timer = setTimeout(() => { void handleSave(); }, 600);
    return () => clearTimeout(timer);
  }, [isEditing, dirty, editError, isSaving, handleSave]);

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
              onClick={() => void handleSave()}
              disabled={isSaving || !dirty}
            >
              {isSaving ? "Saving…" : "Save"}
            </button>
          )}
          {isEditing && dirty && <button className="btn-icon" disabled={isSaving} onClick={() => {
            setDraftSections(toEditableSections(structure?.sections ?? []));
            setDirty(false); onDirtyChange(false); setEditError(null); setIsEditing(false);
          }}>Discard draft</button>}
          <button
            disabled={!canSave || isSaving || isStructureLoading}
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
      {isEditing && <p role="status">{isSaving ? "Saving to library…" : dirty ? "Unsaved edits — finish or discard before switching songs." : saved ? "Saved to library." : "Changes save automatically."}</p>}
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
                        disabled={isSaving}
                        aria-label={`Section ${idx + 1} name`}
                      />
                      <button
                        className="btn-icon"
                        style={{ fontSize: "14px", color: "#ff4444" }}
                        onClick={() => handleDelete(idx)}
                        disabled={isSaving}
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
                        disabled={isSaving}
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
                        disabled={isSaving}
                        aria-label={`Section ${idx + 1} end time`}
                      />
                    </div>
                  </div>
                ))
              )}
              <button
                className="btn-primary mt-2"
                style={{ width: "100%" }}
                disabled={isSaving}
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
          ) : structure?.sections?.length ? (
            structure.sections.map((sec: Section, idx: number) => (
              <button type="button"
                key={idx}
                className="glass-panel-inner section-row mb-1 flex justify-between items-center cursor-pointer hover:border-cyan"
                onClick={() => onJumpToTime(sec.start)}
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
                  {formatTimestamp(sec.start)}
                </span>
              </button>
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
              {canSave ? "No sections yet. Use Edit to create your own." : WORKSPACE_PREVIEW ? PREVIEW_LIBRARY ? "Save a song to the private library to edit its structure." : "Structure unavailable in Preview" : "Structure not requested"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const API_URL = deployment?.gateway ?? "";

export { activeLyricIndex as getActiveLyricIndex } from "./components/LyricsPanel";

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
  const { session, initialize } = useAuthStore();
  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    void initialize().then(stop => {
      if (disposed) stop();
      else cleanup = stop;
    });
    return () => { disposed = true; cleanup?.(); };
  }, [initialize]);
  return <Workspace key={session?.user.id ?? "signed-out"} />;
}

function Workspace() {
  const { session, initialized, signOut } = useAuthStore();
  const [authMode, setAuthMode] = useState<"landing" | "login" | "register">("landing");
  const [path, setPath] = useState(window.location.pathname);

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
  const [speed, setPlaybackSpeed] = useState(1);
  const countInTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const playbackRequest = useRef(0);
  const [transposeSteps, setTransposeSteps] = useState(0);
  const transposeEnabled = transposeSteps !== 0;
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
  const [showAnalysis, setShowAnalysis] = useState(true);
  const [showImport, setShowImport] = useState(true);
  const [showStats, setShowStats] = useState(true);
  const [showControls, setShowControls] = useState(true);
  const [showTransport, setShowTransport] = useState(true);

  // API Integration States
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [structure, setStructure] = useState<StructureResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [quickOptions, setQuickOptions] = useState({ tempo: true, tonality: true, harmony: true });
  const [isStructureLoading, setIsStructureLoading] = useState(false);
  const [isLyricsLoading, setIsLyricsLoading] = useState(false);
  const [lyricsError, setLyricsError] = useState<string | null>(null);
  const [structureError, setStructureError] = useState<string | null>(null);
  const structureTask = useRef<AbortController | null>(null);
  const lyricsTask = useRef<AbortController | null>(null);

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
  const [previewEntries, setPreviewEntries] = useState<PreviewLibraryEntry[]>([]);
  const [previewLibraryLoading, setPreviewLibraryLoading] = useState(false);
  const [previewLibraryError, setPreviewLibraryError] = useState<string | null>(null);
  const [previewEntry, setPreviewEntry] = useState<PreviewLibraryEntry | null>(null);
  const [previewLibraryBusy, setPreviewLibraryBusy] = useState(false);
  const previewBusyRef = useRef(false);
  const [structureDirty, setStructureDirty] = useState(false);
  const structureDirtyRef = useRef(false);
  const markStructureDirty = React.useCallback((dirty: boolean) => {
    structureDirtyRef.current = dirty;
    setStructureDirty(dirty);
  }, []);
  const libraryRequest = useRef<AbortController | null>(null);
  const libraryOperation = useRef<AbortController | null>(null);
  const libraryToken = React.useCallback(async () => {
    const {data} = await supabase.auth.getSession();
    if (!accountId || data.session?.user.id !== accountId) throw new Error("Please sign in again.");
    return data.session.access_token;
  }, [accountId]);
  const reloadPreviewLibrary = React.useCallback(async () => {
    if (!PREVIEW_LIBRARY || !accountId) return;
    libraryRequest.current?.abort();
    const controller = new AbortController();
    libraryRequest.current = controller;
    setPreviewLibraryLoading(true);
    setPreviewLibraryError(null);
    try {
      const entries = await listPreviewLibrary(await libraryToken(), controller.signal);
      if (!controller.signal.aborted) setPreviewEntries(entries);
    } catch (e) {
      if (!controller.signal.aborted) setPreviewLibraryError(e instanceof Error ? e.message : "Could not load library.");
    } finally {
      if (!controller.signal.aborted) setPreviewLibraryLoading(false);
    }
  }, [accountId, libraryToken]);
  useEffect(() => {
    void reloadPreviewLibrary();
    return () => { libraryRequest.current?.abort(); libraryOperation.current?.abort(); };
  }, [reloadPreviewLibrary]);
  const rememberEntry = (entry: PreviewLibraryEntry) => {
    libraryRequest.current?.abort();
    setPreviewLibraryLoading(false);
    setPreviewEntries(previous => [entry, ...previous.filter(item => item.job_id !== entry.job_id)]);
  };
  const beginLibraryMutation = () => {
    if (previewBusyRef.current) throw new Error("Another library operation is still in progress.");
    previewBusyRef.current = true;
    setPreviewLibraryBusy(true);
    setPreviewLibraryError(null);
    const controller = new AbortController();
    libraryOperation.current = controller;
    return controller;
  };
  const finishLibraryMutation = (controller: AbortController) => {
    if (libraryOperation.current !== controller) return;
    libraryOperation.current = null;
    previewBusyRef.current = false;
    setPreviewLibraryBusy(false);
  };
  const maySwitchSong = () => {
    if (!structureDirtyRef.current && !previewBusyRef.current) return true;
    setError("Finish or discard unsaved structure edits before switching songs or logging out.");
    return false;
  };
  useEffect(() => {
    if (!structureDirty && !previewLibraryBusy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [structureDirty, previewLibraryBusy]);
  const [pickedStems, setPickedStems] = useState<PreviewStem[]>([]);
  const [savedStems, setSavedStems] = useState<PreviewStem[]>([]);
  const [selectingStems, setSelectingStems] = useState(false);
  const [previewMode, setPreviewMode] = useState<WorkspaceMode>("quick");
  const [previewJob, setPreviewJob] = useState<{id: string; owner: string; split?: boolean} | null>(null);
  const [legacyLibraryQuery, setLegacyLibraryQuery] = useState("");
  const [legacyLibrarySort, setLegacyLibrarySort] = useState("recent");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showNewGroupInput, setShowNewGroupInput] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [urlInput, setUrlInput] = useState("");
  const localUploadRef = useRef<AbortController | null>(null);
  const localAudioUrlRef = useRef<string | null>(null);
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
      localUploadRef.current?.abort();
      if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
      localAudioUrlRef.current = null;
      projectLoadAbortRef.current?.abort();
    };
  }, [accountId]);

  useEffect(() => () => {
    structureTask.current?.abort();
    lyricsTask.current?.abort();
  }, []);

  const cancelStart = () => {
    playbackRequest.current++;
    if (countInTimer.current !== null) clearInterval(countInTimer.current);
    countInTimer.current = null;
    setIsCountingIn(false);
  };

  const resetAnalysis = () => {
    cancelStart();
    structureTask.current?.abort();
    lyricsTask.current?.abort();
    setIsStructureLoading(false);
    setIsLyricsLoading(false);
    setLyricsError(null);
    setStructureError(null);
  };

  const refreshLibrary = () => { fetchLibrary(); };

  const fetchStructureAsync = async (payload: object) => {
    structureTask.current?.abort();
    const controller = new AbortController();
    structureTask.current = controller;
    setIsStructureLoading(true);
    setStructureError(null);
    try {
      const data = await runAnalysisJob<StructureResult>(
        authFetch, API_URL, "structure", payload, controller.signal,
      );
      if (!data.sections?.length || data.error) throw new Error("No sections found.");
      if (!controller.signal.aborted) {
        if (currentProjectId) {
          const resp = await authFetch(`${API_URL}/api/songs/${currentProjectId}/structure`, {
            method: "PATCH", headers: {"Content-Type":"application/json"}, body: JSON.stringify({sections:data.sections}),
            signal:controller.signal,
          });
          if (!resp.ok) throw new Error("Could not save generated structure.");
        }
        if (!controller.signal.aborted) setStructure(data);
      }
    } catch {
      if (!controller.signal.aborted) setStructureError("Structure unavailable. Check the local model or service.");
    } finally {
      if (!controller.signal.aborted) setIsStructureLoading(false);
    }
  };

  const fetchLyricsAsync = async (filePath: string) => {
    lyricsTask.current?.abort();
    const controller = new AbortController();
    lyricsTask.current = controller;
    setIsLyricsLoading(true);
    setLyricsError(null);
    try {
      const data = await runAnalysisJob<{ lyrics: LyricSegment[] }>(
        authFetch, API_URL, "lyrics", { filePath }, controller.signal,
      );
      if (!Array.isArray(data.lyrics) || !data.lyrics.length) throw new Error("No lyrics found.");
      if (!controller.signal.aborted) setResult(prev => prev && ({ ...prev, lyrics: data.lyrics }));
    } catch {
      if (!controller.signal.aborted) setLyricsError("Lyrics unavailable. Check the transcription service.");
    } finally {
      if (!controller.signal.aborted) setIsLyricsLoading(false);
    }
  };

  __testHooks.refreshLibrary = refreshLibrary;

  const deleteProject = async (id: string) => {
    if (!maySwitchSong()) return;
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
    if (!maySwitchSong()) return;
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
    const channels = stems.current;
    return () => {
      if (countInTimer.current !== null) clearInterval(countInTimer.current);
      pitchShiftRef.current?.dispose();
      for (const audio of Object.values(channels)) {
        audio.pause();
        audio.removeAttribute("src");
      }
    };
  }, []);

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
      audio.pause();
      audio.removeAttribute("src");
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
    if (!maySwitchSong()) return;
    resetAnalysis();
    setLoading(false);
    setImportProgress(null);
    localUploadRef.current?.abort();
    if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
    localAudioUrlRef.current = null;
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
      activeChannels(stems.current).forEach(audio => { audio.pause(); audio.removeAttribute("src"); });
      const originalEl = stems.current.original;
      setVolumes({ original: 80 });
      setMutes({ original: false });
      setSolos({ original: false });
      void loadAudioMetadata(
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
    } else {
      activeChannels(stems.current).forEach(audio => { audio.pause(); audio.removeAttribute("src"); });
      setVolumes({});
      setMutes({});
      setSolos({});
    }

  };

  const fileInputRef = useRef<HTMLInputElement>(null);

  const pitchShiftRef = useRef<ReturnType<typeof createPitchBus> | null>(null);
  const stemGainNodesRef = useRef<Record<string, GainNode>>({});

  const initAudioPipeline = async () => {
    if (!pitchShiftRef.current) {
      const context = new AudioContext();
      const bus = createPitchBus(context);
      bus.setPitch(transposeSteps);
      pitchShiftRef.current = bus;
      const anySolo = Object.values(solos).some(Boolean);
      for (const [name, audio] of Object.entries(stems.current)) {
        const gain = context.createGain();
        stemGainNodesRef.current[name] = gain;
        applyLiveStemGain(audio, gain, calculateStemGain(
          volumes[name], masterVol, Boolean(mutes[name]), Boolean(solos[name]), anySolo,
        ));
        context.createMediaElementSource(audio).connect(gain).connect(bus.input);
      }
    }
    await pitchShiftRef.current.resume();
  };

  const [isDragging, setIsDragging] = useState(false);
  const [sliderTime, setSliderTime] = useState(0);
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
      const audioElements = activeChannels(stems.current);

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

  useEffect(() => {
    setSpeed(activeChannels(stems.current), speed);
  }, [speed]);

  useEffect(() => {
    pitchShiftRef.current?.setPitch(transposeSteps);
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
    const beatInterval = 60 / (bpm * speed); // seconds per beat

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
  }, [isMetroActive, result?.bpm, result?.time_signature, speed]);
  // ────────────────────────────────────────────────────────────────────────

  // Sync time
  useEffect(() => {
    const interval = setInterval(() => {
      if (isPlaying) {
        const channels = activeChannels(stems.current);
        if (!channels.length) return;
        alignChannels(channels);
        const current = channels[0].currentTime;
        const safeDuration = readDuration();
        const safeCurrent = clampTime(current, safeDuration);
        setCurrentTime(safeCurrent);
        if (!isDragging) {
          setSliderTime(safeCurrent);
        }

      }
    }, 100);
    return () => clearInterval(interval);
  }, [isPlaying, result, isDragging]);

  const startMix = React.useCallback(async () => {
    const request = ++playbackRequest.current;
    try {
      await playChannels(activeChannels(stems.current), speed);
      if (request === playbackRequest.current) setIsPlaying(true);
    } catch {
      if (request !== playbackRequest.current) return;
      setIsPlaying(false);
      setError("Playback failed. Reload the original or the selected tracks.");
    }
  }, [speed]);

  useEffect(() => {
    const elements = stems.current;
    const handleEnded = (event: Event) => {
      const channels = activeChannels(elements);
      if (event.target !== channels[0]) return;
      channels.forEach(audio => audio.pause());
      syncStemsToTime(0);
      if (repeatEnabled) void startMix();
      else setIsPlaying(false);
    };
    const tracks = Object.values(elements);
    tracks.forEach(audio => audio.addEventListener("ended", handleEnded));
    return () => tracks.forEach(audio => audio.removeEventListener("ended", handleEnded));
  }, [repeatEnabled, syncStemsToTime, startMix]);

  const handlePlayPause = async (restart = false) => {
    if (isCountingIn) { cancelStart(); return; }
    if (isPlaying) {
      cancelStart();
      Object.values(stems.current).forEach((a) => a.pause());
      setIsPlaying(false);
      return;
    }

    // Capture the time we want to start from.
    // If we are currently dragging the slider, use that value.
    // Otherwise, we use the current tracked time.
    const targetTime = restart ? 0 : isDragging ? sliderTime : currentTime;

    // If we were dragging, we need to finalize the seek across all stems.
    if (isDragging) {
      setIsDragging(false);
      syncStemsToTime(targetTime);
    }

    // Start Web Audio from the user gesture.
    const request = ++playbackRequest.current;
    try {
      await initAudioPipeline();
      if (request !== playbackRequest.current) return;
    } catch {
      setError("The audio device could not start.");
      return;
    }

    // Count-in logic
    if (countInEnabled) {
      setIsCountingIn(true);
      const bpm = result?.bpm ?? 120;
      const beatIntervalMs = (60 / (bpm * speed)) * 1000;
      let count = 0;
      const interval = setInterval(() => {
        // If metronome is enabled, the scheduler handles clicks.
        // Otherwise, we play a manual click for the count-in.
        if (!metronomeEnabled) playClick();
        count++;
        if (count >= 4) {
          clearInterval(interval);
          countInTimer.current = null;
          setIsCountingIn(false);
          // Final sync before starting playback to ensure all stems are aligned
          syncStemsToTime(targetTime);
          void startMix();
        }
      }, beatIntervalMs);
      countInTimer.current = interval;
      return;
    }

    await startMix();
  };

  const skipToStart = () => {
    syncStemsToTime(0);
    if (!isPlaying) void handlePlayPause(true);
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
    if (WORKSPACE_PREVIEW) {
      if (!PREVIEW_LIBRARY || !previewEntry || previewEntry.job_id !== previewJob?.id) {
        throw new Error("Save the song to your private library first.");
      }
      const controller = beginLibraryMutation();
      try {
        const updated = await patchPreviewLibrary(previewEntry, {sections}, await libraryToken(), controller.signal);
        if (controller.signal.aborted) throw new Error("Save interrupted.");
        rememberEntry(updated);
        setPreviewEntry(updated);
        setStructure({sections:updated.sections});
      } finally { finishLibraryMutation(controller); }
      return;
    }
    if (!currentProjectId) throw new Error("Save the song to the library first.");
    const resp = await authFetch(`${API_URL}/api/songs/${currentProjectId}/structure`, {
      method: "PATCH", headers: {"Content-Type":"application/json"}, body: JSON.stringify({sections}),
    });
    if (!resp.ok) throw new Error("Could not save structure. Your draft is still open; retry.");
    setStructure({sections});
    void fetchLibrary();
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
    // Capture the actual playhead when the async selection completes, not when it starts.
    const previousNames = new Set(
      Object.keys(stems.current).filter(name => stems.current[name].getAttribute("src")),
    );
    const lead = activeChannels(stems.current)[0];
    const savedTime = lead ? clampTime(lead.currentTime, durationGuardRef.current) : 0;
    const tracks = originalOnly ? {} : remote.stems ?? {};
    const names = Object.keys(tracks);
    const nextNames = names.length ? names : ["original"];

    cancelStart();
    for (const audio of Object.values(stems.current)) {
      audio.pause();
      audio.removeAttribute("src");
    }
    setIsPlaying(false);

    // Keep settings only for channels that remain active. Inactive solos must
    // not silence the new mix, and a newly imported song starts with defaults.
    const retain = <T,>(previous: Record<string, T>, fallback: T): Record<string, T> =>
      Object.fromEntries(nextNames.map(name => [
        name, previousNames.has(name) ? previous[name] ?? fallback : fallback,
      ]));
    setVolumes(previous => retain(previous, 80));
    setMutes(previous => retain(previous, false));
    setSolos(previous => retain(previous, false));
    setResult(current => current && ({...current,extracted_stems:names.length ? tracks : undefined}));

    if (names.length) toPreviewStemPlayback(tracks);
    else if (remote.originalUrl) void loadAudioMetadata(stems.current.original, remote.originalUrl, value => {
      durationGuardRef.current = value;
      setDuration(value);
      setDurationReady(true);
    }, signal);

    // New sources seek to the retained position before playback is restarted
    // by the user. This also avoids a late selection overriding a manual pause.
    syncStemsToTime(savedTime);
  };

  const updateCatalogStems = async () => {
    if (!previewJob || previewJob.owner !== accountId || previewJob.split === false || loading || !result || selectingStems) return;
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
      const data = await readPreviewStatus(previewJob.id, session.access_token, controller.signal, previewJob.split ?? STRICT_LINK_PREVIEW);
      if (controller.signal.aborted || !data.originalUrl) return;
      if (previewJob.split ?? STRICT_LINK_PREVIEW) { displayCatalogAudio(data,controller.signal,true); return; }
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
      const data = await readPreviewStatus(previewJob.id, session.access_token, controller.signal, previewJob.split ?? STRICT_LINK_PREVIEW);
      if (controller.signal.aborted) return;
      if (previewJob.split ?? STRICT_LINK_PREVIEW) { displayCatalogAudio(data,controller.signal); return; }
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

  const acceptPreviewResult = (remote: PreviewStatus, accountId: string, split = STRICT_LINK_PREVIEW, displayStems = true) => {
    const summary = remote.analysis;
    if (!summary) return;
    setPreviewJob({id: remote.jobId, owner: accountId, split});
    setResult({
      bpm: summary.bpm,
      key: summary.key,
      time_signature: summary.timeSignature,
      duration_seconds: summary.durationSeconds,
      chords: summary.chords,
    });
    if (displayStems && !split && remote.stems && Object.keys(remote.stems).length === 4) {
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

  const ensureSongSaved = async (jobId: string, metadata: {title:string; artist:string}, signal: AbortSignal) => {
    if (!PREVIEW_LIBRARY) return;
    try {
      const entry = await ensurePreviewLibrary(jobId, metadata, await libraryToken(), signal);
      if (signal.aborted) return;
      rememberEntry(entry);
      setPreviewEntry(entry);
      setNowPlaying({title:entry.title, artist:entry.artist});
      setStructure({sections:entry.sections});
    } catch (e) {
      if (!signal.aborted) setPreviewLibraryError(e instanceof Error ? e.message : "Song could not be saved.");
    }
  };
  const saveImportedPreviewSong = async (jobId: string, metadata: {title:string; artist:string}, signal: AbortSignal) => {
    if (!PREVIEW_LIBRARY || signal.aborted) return;
    const controller = beginLibraryMutation();
    try { await ensureSongSaved(jobId, metadata, AbortSignal.any([signal, controller.signal])); }
    finally { finishLibraryMutation(controller); }
  };
  const saveCurrentPreviewSong = async () => {
    if (!previewJob || !nowPlaying || !result || loading || !maySwitchSong()) return;
    const controller = beginLibraryMutation();
    try { await ensureSongSaved(previewJob.id, nowPlaying, controller.signal); }
    finally { finishLibraryMutation(controller); }
  };
  const openPreviewSong = async (entry: PreviewLibraryEntry) => {
    if (!accountId || !maySwitchSong() || loading || selectingStems) return;
    const controller = beginLibraryMutation();
    try {
      const remote = await readPreviewStatus(entry.job_id, await libraryToken(), controller.signal, entry.catalog);
      if (controller.signal.aborted || remote.status !== "succeeded" || !remote.analysis)
        throw new Error("Saved audio is no longer available.");
      resetAnalysis();
      localUploadRef.current?.abort();
      projectLoadAbortRef.current?.abort();
      if (localAudioUrlRef.current) URL.revokeObjectURL(localAudioUrlRef.current);
      localAudioUrlRef.current = null;
      const playback = new AbortController();
      localUploadRef.current = playback;
      for (const audio of Object.values(stems.current)) { audio.pause(); audio.removeAttribute("src"); }
      setIsPlaying(false);
      setCurrentTime(0);
      setSliderTime(0);
      setPreviewEntry(entry);
      setNowPlaying({title:entry.title, artist:entry.artist});
      setStructure({sections:entry.sections});
      acceptPreviewResult(remote, accountId, entry.catalog, false);
      setPreviewMode(Object.keys(remote.stems ?? {}).length ? "stems" : "quick");
      setPickedStems(remote.selected ?? []);
      setSavedStems(remote.selected ?? []);
      displayCatalogAudio(remote, playback.signal);
      setError(null);
    } catch (e) { if (!controller.signal.aborted) setPreviewLibraryError(e instanceof Error ? e.message : "Could not open song."); }
    finally { finishLibraryMutation(controller); }
  };
  const editPreviewSong = async (entry: PreviewLibraryEntry) => {
    if (!maySwitchSong()) return;
    const title = window.prompt("Update title",entry.title)?.trim();
    if (!title) return;
    const artist = window.prompt("Update artist",entry.artist)?.trim();
    if (!artist) return;
    const controller = beginLibraryMutation();
    try {
      const updated = await patchPreviewLibrary(entry, {title,artist}, await libraryToken(), controller.signal);
      if (controller.signal.aborted) return;
      rememberEntry(updated);
      if (previewEntry?.job_id === entry.job_id) {
        setPreviewEntry(updated);
        setNowPlaying({title:updated.title, artist:updated.artist});
        setStructure({sections:updated.sections});
      }
    } catch (e) { if (!controller.signal.aborted) setPreviewLibraryError(e instanceof Error ? e.message : "Could not save changes."); }
    finally { finishLibraryMutation(controller); }
  };
  const removePreviewSong = async (entry: PreviewLibraryEntry) => {
    if (!maySwitchSong() || !window.confirm("Remove this song and its saved metadata from your library? Cached audio is not deleted.")) return;
    const controller = beginLibraryMutation();
    try {
      await removePreviewLibrary(entry, await libraryToken(), controller.signal);
      if (controller.signal.aborted) return;
      libraryRequest.current?.abort();
      setPreviewLibraryLoading(false);
      setPreviewEntries(previous => previous.filter(item => item.job_id !== entry.job_id));
      if (previewEntry?.job_id === entry.job_id) setPreviewEntry(null);
    } catch (e) { if (!controller.signal.aborted) setPreviewLibraryError(e instanceof Error ? e.message : "Could not remove song."); }
    finally { finishLibraryMutation(controller); }
  };

  const handleCatalogImport = async () => {
    if (!STRICT_LINK_PREVIEW || !accountId || loading || selectingStems || !maySwitchSong()) return;
    resetAnalysis();
    localUploadRef.current?.abort();
    projectLoadAbortRef.current?.abort();
    const controller = new AbortController();
    localUploadRef.current = controller;
    setError(null);
    setNowPlaying(null);
    setPreviewEntry(null);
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
    let originalReady = false;
    try {
      const {data: {session: catalogSession}} = await supabase.auth.getSession();
      if (controller.signal.aborted) return;
      if (catalogSession?.user.id !== accountId) throw new Error("Please sign in again to test this link.");
      const remote = await runCatalogPreview(urlInput, catalogSession.access_token, controller.signal,
        (stage) => setImportProgress({stage, progress: 0}),
        (status) => {
          if (controller.signal.aborted || localUploadRef.current !== controller) return;
          originalReady = true;
          setNowPlaying({title: "Vocal Sample 37", artist: "Enlia"});
          setPreviewJob({id: status.jobId, owner: accountId});
          setPickedStems([]);
          setSavedStems([]);
          displayCatalogAudio(status, controller.signal, true);
        });
      if (controller.signal.aborted || localUploadRef.current !== controller || !remote.analysis) return;
      // Preserve the media element, mixer, seek position and playback state.
      acceptPreviewResult(remote, accountId);
      setPickedStems(remote.selected ?? []);
      setSavedStems(remote.selected ?? []);
      await saveImportedPreviewSong(remote.jobId, {title:"Vocal Sample 37", artist:"Enlia"}, controller.signal);
    } catch (e: unknown) {
      if (!controller.signal.aborted) {
        const message = e instanceof Error ? e.message : "The verified link could not be imported.";
        setError(originalReady ? "Analysis unavailable. The verified original remains playable. " + message : message);
      }
    } finally {
      if (!controller.signal.aborted && localUploadRef.current === controller) {
        setLoading(false);
        setImportProgress(null);
      }
    }
  };

  const analyzeFile = async (selectedFile: File) => {
    if (!accountId || !maySwitchSong()) return;
    resetAnalysis();
    setPreviewEntry(null);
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
        acceptPreviewResult(remote, accountId, false);
        await saveImportedPreviewSong(remote.jobId, {title:fileName, artist:"Private Preview"}, controller.signal);
        if (controller.signal.aborted) return;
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
      for (const [name, enabled] of Object.entries(quickOptions)) {
        form.append(name, String(enabled));
      }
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
          await startMix();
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
      const channels = exportChannels(stems.current, volumes, mutes, solos, masterVol);
      const wavArrayBuffer = await renderExportMix(channels, transposeSteps, (url) => {
        // Signed storage URLs already carry their own permission. Never send
        // the application bearer token to storage or other external origins.
        if (API_URL && new URL(url).origin === new URL(API_URL).origin) {
          return authFetch(url, { redirect: "error" });
        }
        return fetch(url, { credentials: "omit", redirect: "error" });
      });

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
    setTransposeSteps(prev => Math.max(-12, Math.min(12, prev + delta)));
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

  const legacyQuery = legacyLibraryQuery.trim().toLocaleLowerCase();
  const visibleProjects = projects.filter(project => (project.title + " " + project.artist).toLocaleLowerCase().includes(legacyQuery));
  visibleProjects.sort((a,b) => legacyLibrarySort === "title" ? a.title.localeCompare(b.title) :
    (b.dateAdded ?? "").localeCompare(a.dateAdded ?? ""));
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
    <div className="app-container workstation">
      <header className="workspace-view-bar" aria-label="Workspace panels">
        <h1 className="neon-text-gradient">AI MUSIC WORKSTATION</h1>
        <div className="workspace-panel-buttons" role="group" aria-label="Show or hide panels">
          {([
            ["Library", showLibrary, setShowLibrary],
            ["Chords / Scale", showAnalysis, setShowAnalysis],
            ["Import", showImport, setShowImport],
            ["Analysis", showStats, setShowStats],
            ["Playback controls", showControls, setShowControls],
            ["Lyrics", showLyrics, setShowLyrics],
            ["Mixer", showStemMixer, setShowStemMixer],
            ["Transport", showTransport, setShowTransport],
            ["Structure", showStructure, setShowStructure],
          ] as const).map(([label, visible, setter]) => (
            <button type="button" key={label} className="toggle-btn"
              aria-pressed={visible} data-active={visible ? "true" : "false"}
              onClick={() => setter(!visible)}>{label}</button>
          ))}
          <button className="btn-icon" onClick={() => {
            setShowLibrary(false); setShowAnalysis(false); setShowImport(false);
            setShowStats(false); setShowControls(false); setShowLyrics(true);
            setShowStemMixer(false); setShowTransport(false); setShowStructure(false);
          }}>Lyrics only</button>
          <button className="btn-icon" onClick={() => {
            setShowLibrary(false); setShowAnalysis(true); setActiveTab("chord"); setShowImport(false);
            setShowStats(false); setShowControls(false); setShowLyrics(true);
            setShowStemMixer(false); setShowTransport(false); setShowStructure(false);
          }}>Lyrics + chords</button>
          <button className="btn-icon" onClick={() => {
            setShowLibrary(true); setShowAnalysis(true); setShowImport(true);
            setShowStats(true); setShowControls(true); setShowLyrics(true);
            setShowStemMixer(true); setShowTransport(true); setShowStructure(true);
          }}>Show all</button>
        </div>
        <button className="btn-icon" disabled={structureDirty || previewLibraryBusy} onClick={async () => { if (!maySwitchSong()) return; await signOut(); navigate("/landing"); }}>Log out</button>
      </header>
      <div className="workstation-columns">
      {/* COLUMN 1: LIBRARY */}
      {WORKSPACE_PREVIEW ? (
        <aside className="col-library" hidden={!showLibrary}>
          <div className="glass-panel">
            <h2 className="section-title">Private Preview</h2>
            <p>{STRICT_LINK_PREVIEW
              ? "Strict link test. Only the reviewed Audius recording is enabled; no other recording will be substituted."
              : "This test workspace keeps audio in a separate private bucket. The production library and link imports are not connected."}</p>
            {STRICT_LINK_PREVIEW && <p><a href={CATALOG_SAMPLE_URL} target="_blank" rel="noreferrer">Vocal Sample 37 by Enlia</a>
              {" · "}<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>
              {" · Optional stems are locally processed derivatives."}</p>}
            {PREVIEW_LIBRARY && <PreviewLibrary
              entries={previewEntries} currentId={previewJob?.id}
              loading={previewLibraryLoading} error={previewLibraryError}
              busy={previewLibraryBusy || structureDirty || loading || selectingStems}
              canSave={Boolean(previewJob && result && !previewEntry)}
              refresh={() => void reloadPreviewLibrary()} save={() => void saveCurrentPreviewSong()}
              open={entry => void openPreviewSong(entry)} edit={entry => void editPreviewSong(entry)}
              remove={entry => void removePreviewSong(entry)}
            />}
            <button type="button" className="btn-primary" disabled={structureDirty || previewLibraryBusy} onClick={async () => {
              if (!maySwitchSong()) return;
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
      <div className={`library-shell ${showLibrary ? "" : "is-collapsed"}`} hidden={!showLibrary}>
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
                    if (!maySwitchSong()) return;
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
              aria-label="Search library" value={legacyLibraryQuery} onChange={event => setLegacyLibraryQuery(event.target.value)}
            />
            <div className="flex gap-1 mb-2">
              <select className="input-dark" aria-label="Sort library" value={legacyLibrarySort} onChange={event => setLegacyLibrarySort(event.target.value)}>
                <option value="recent">Latest</option>
                <option value="title">A-Z</option>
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
                const groupSongs = visibleProjects.filter(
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
              {visibleProjects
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
      <div className="col-analysis" hidden={!showAnalysis}>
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
                      —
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

        <section className="workspace-panel-stack" hidden={!showImport}>
        {/* Import Section — collapses to Now Playing bar when a song is loaded */}
        {nowPlaying && (!loading || (STRICT_LINK_PREVIEW && previewJob)) ? (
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
              disabled={structureDirty || previewLibraryBusy}
              onClick={() => {
                if (!maySwitchSong()) return;
                setPreviewEntry(null);
                resetAnalysis();
                localUploadRef.current?.abort();
                setLoading(false);
                setImportProgress(null);
                setSelectingStems(false);
                setPreviewJob(null);
                setPickedStems([]);
                setSavedStems([]);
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
                  <fieldset className="mb-2">
                    <legend>Quick analysis</legend>
                    {(["tempo", "tonality", "harmony"] as const).map(name => (
                      <label key={name}>
                        <input type="checkbox" checked={quickOptions[name]}
                          onChange={event => setQuickOptions({ ...quickOptions, [name]: event.target.checked })} />
                        {{ tempo: "BPM and meter", tonality: "Key", harmony: "Chords" }[name]}{" "}
                      </label>
                    ))}
                    <p>Open a file you have permission to use. Clear all three to skip analysis.
                      Links require a verified source in the private Preview.</p>
                  </fieldset>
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
            {((previewJob.split ?? STRICT_LINK_PREVIEW) ? savedStems.length > 0 : previewMode === "stems") && (
              <button type="button" className="btn-primary" onClick={refreshPreviewStems}>Load private stems</button>
            )}
          </div>
        )}
        {STRICT_LINK_PREVIEW && previewJob && loading && (
          <p role="status">Original ready. Quick analysis is running…</p>
        )}
        {STRICT_LINK_PREVIEW && previewJob && previewJob.split !== false && previewJob.owner === accountId && result && !loading && (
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
          <p role="status">{result.analysis_status && Object.values(result.analysis_status).every(value => value === "skipped")
            ? "Original ready. Analysis skipped. Not saved to your library."
            : "Quick analysis complete. Not saved to your library."}</p>
        )}
        {result?.analysis_status && (
          <p role="status">BPM {result.analysis_status.bpm} · Key {result.analysis_status.key} · Chords {result.analysis_status.chords}</p>
        )}
        {structureError && <p role="alert">{structureError}</p>}
        {result?.original_path && nowPlaying && (
          <div className="flex gap-2">
            <button type="button" className="btn-primary" disabled={isLyricsLoading}
              onClick={() => fetchLyricsAsync(result.original_path!)}>
              Transcribe lyrics
            </button>
            <button type="button" className="btn-primary" disabled={isStructureLoading || !durationReady}
              onClick={() => fetchStructureAsync({ title: nowPlaying.title, artist: nowPlaying.artist,
                duration, filePath: result.original_path })}>
              Analyze structure
            </button>
          </div>
        )}

        </section>
        {/* Analysis Data (Tempo, Key, Transpose, Metronome) */}
        <div className="flex gap-2" hidden={!showStats}>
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
                {result?.bpm ? Math.round(result.bpm * speed) : "—"}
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
        <div className="glass-panel flex flex-col items-center gap-3" hidden={!showControls}>
          <label className="flex items-center gap-2">Master volume <input type="range" min="1" max="100" value={masterVol} onChange={(e) => setMasterVol(Number(e.target.value))} aria-label="Master volume" /><VolumeInput value={masterVol} onChange={setMasterVol} /></label>
          <label className="flex items-center gap-2">
            Speed
            <select className="input-dark" aria-label="Playback speed" value={speed}
              disabled={isCountingIn} onChange={event => setPlaybackSpeed(Number(event.target.value))}>
              {[0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5].map(rate => (
                <option key={rate} value={rate}>{Math.round(rate * 100)}%</option>
              ))}
            </select>
          </label>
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

        {showLyrics && <LyricsPanel
          lines={result?.lyrics ?? []}
          time={currentTime}
          playing={isPlaying}
          songKey={currentProjectId ?? previewJob?.id ?? nowPlaying?.title ?? ""}
          emptyMessage={lyricsError ?? (isLyricsLoading ? "Transcribing lyrics with Whisper..."
            : WORKSPACE_PREVIEW ? "Lyrics unavailable in Preview" : "Lyrics not requested")}
          onSeek={jumpToTime}
        />}

        {/* Mixer */}
        <div className="glass-panel" style={{ paddingBottom: "4px" }} hidden={!showStemMixer}>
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
                        aria-label={stem + " volume"}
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
                        aria-label={"Mute " + stem}
                        aria-pressed={Boolean(mutes[stem])}
                        onClick={() => toggleMute(stem)}
                      >
                        M
                      </button>
                      <button
                        className={`toggle-btn toggle-solo ${solos[stem] ? "active" : ""}`}
                        aria-label={"Solo " + stem}
                        aria-pressed={Boolean(solos[stem])}
                        onClick={() => toggleSolo(stem)}
                      >
                        S
                      </button>
                    </div>
                  </div>
                ))
              ) : nowPlaying &&
                !result?.extracted_stems &&
                (result?.original_path || previewJob || nowPlaying.artist === "Local Upload") ? (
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
        <div className="glass-panel" style={{ marginTop: "auto" }} hidden={!showTransport}>
          <div className="flex items-center gap-2 mb-2">
            <span style={{ fontSize: "12px", color: "#888", width: "40px" }}>
              {formatTime(currentTime)}
            </span>
            <input
              type="range"
              className="timeline-slider"
              data-testid="timeline-slider"
              aria-label="Seek"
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
              aria-label={isCountingIn ? "Cancel count-in" : isPlaying ? "Pause" : "Play"}
              disabled={!nowPlaying}
              onClick={() => void handlePlayPause()}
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
                !durationReady ? "Load a song first" : "Export WAV with mixer and transpose at original tempo"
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
      <div className="col-sections" hidden={!showStructure}>
        <SongStructurePanel
          key={previewJob?.id ?? currentProjectId ?? "unsaved"}
          canSave={WORKSPACE_PREVIEW ? Boolean(PREVIEW_LIBRARY && previewEntry && previewEntry.job_id === previewJob?.id) : Boolean(currentProjectId)}
          duration={previewEntry?.durationSeconds ?? duration}
          onDirtyChange={markStructureDirty}
          structure={structure}
          isStructureLoading={isStructureLoading}
          onJumpToTime={jumpToTime}
          onSaveSections={saveStructureSections}
          isFolded={!showStructure}
          onToggleFold={() => setShowStructure(!showStructure)}
        />
      </div>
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
