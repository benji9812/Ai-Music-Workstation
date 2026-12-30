import { ENDPOINT, ISOLATED_ORIGIN } from "./deployment";

const MAX_BYTES = 20 * 1024 * 1024;
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const PREVIEW_STEMS = ["vocals", "drums", "bass", "other"] as const;
export type PreviewStem = typeof PREVIEW_STEMS[number];
const CORE = new Set<string>(PREVIEW_STEMS);

export const WORKSPACE_PREVIEW = import.meta.env.VITE_WORKSPACE_PREVIEW_API === ENDPOINT &&
  import.meta.env.VITE_SUPABASE_URL === ISOLATED_ORIGIN;

export const STRICT_LINK_PREVIEW = WORKSPACE_PREVIEW &&
  import.meta.env.VITE_WORKSPACE_CATALOG === "true";
export const CATALOG_SAMPLE_URL =
  "https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm";
export const UNVERIFIED_LINK = "No licensed source has been verified for this exact recording. No substitute was downloaded.";

export type WorkspaceMode = "quick" | "stems";
export type PreviewAnalysis = {
  durationSeconds: number;
  bpm: number | null;
  key: string | null;
  timeSignature?: number;
  chords?: { time: number; chord: string }[];
};
export type PreviewStatus = {
  jobId: string;
  status: "uploading" | "queued" | "running" | "succeeded" | "failed";
  analysis?: PreviewAnalysis;
  originalUrl?: string;
  stems?: Record<string, string>;
  selected?: PreviewStem[];
  selectionStatus?: "queued" | "running" | "succeeded" | "failed" | null;
};

type Asset =
  | { kind: "original"; jobId: string; extension?: string; upload?: boolean }
  | { kind: "stem"; name: string; parentId?: string };

function previewSignedUrl(value: unknown, asset: Asset): string {
  const invalid = () => new Error("Invalid private audio URL.");
  if (typeof value !== "string" || value.length > 8192 || /[\\\s#]/.test(value)) throw invalid();
  const url = new URL(value);
  const route = asset.kind === "original" && asset.upload ? "upload/sign" : "sign";
  const prefix = '/storage/v1/object/' + route + '/aimw-workspace-preview/';
  if (url.origin !== ISOLATED_ORIGIN || url.username || url.password ||
      !url.pathname.startsWith(prefix) || url.searchParams.size !== 1 ||
      !url.searchParams.get("token") || value !== url.href) throw invalid();

  const parts = url.pathname.slice(prefix.length).split("/");
  if (asset.kind === "original") {
    if (parts.length !== 2 || parts[0] !== asset.jobId ||
        !/^input\.(mp3|wav|m4a|mp4|ogg|flac|webm)$/.test(parts[1]) ||
        (asset.extension && parts[1] !== "input." + asset.extension)) throw invalid();
  } else {
    // Split selections may combine previously completed child jobs.
    if (parts.length !== 3 || !ID.test(parts[0]) || !ID.test(parts[1]) ||
        (asset.parentId && parts[0] !== asset.parentId) ||
        parts[2] !== asset.name + ".mp3") throw invalid();
  }
  return url.href;
}

function safeInput(file: File) {
  if (file.size < 1 || file.size > MAX_BYTES || !/\.(mp3|wav|m4a|mp4|ogg|flac|webm)$/i.test(file.name)) {
    throw new Error("Select an MP3, WAV, M4A, MP4, OGG, FLAC or WebM file no larger than 20 MiB.");
  }
  return {
    name: file.name,
    sizeBytes: file.size,
    mimeType: /^(audio\/[a-z0-9.+-]+|video\/(mp4|webm))$/i.test(file.type) ? file.type : "",
  };
}

async function call<T>(path: string, token: string, signal: AbortSignal, payload?: object): Promise<T> {
  const response = await fetch(ENDPOINT + path, {
    method: payload ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${token}`,
      ...(payload ? { "content-type": "application/json" } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (response.status === 422 && (path === "/catalog" || path === "/catalog-import")) throw new Error(UNVERIFIED_LINK);
  if (response.status === 401 || response.status === 403) throw new Error("Sign in with an approved Preview account.");
  if (response.status === 409 && path.startsWith("/library-")) throw new Error("This song changed elsewhere. Discard the unsaved draft, refresh the library, and reopen it before editing again.");
  if (response.status === 409 || response.status === 429) throw new Error("Preview queue is full or the job has already moved on.");
  if (!response.ok) throw new Error(`The Preview API returned HTTP ${response.status}.`);
  return response.json();
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

export async function readPreviewStatus(jobId: string, token: string, signal: AbortSignal, split = false): Promise<PreviewStatus> {
  if (!ID.test(jobId)) throw new Error("Invalid Preview job.");
  const data = await call<PreviewStatus>(`/${split ? "split-status" : "status"}?jobId=${encodeURIComponent(jobId)}`, token, signal);
  if (!data || data.jobId !== jobId) throw new Error("Unexpected Preview job.");
  if (data.originalUrl || data.status === "succeeded") {
    data.originalUrl = previewSignedUrl(data.originalUrl, {
      kind: "original", jobId, extension: split ? "wav" : undefined,
    });
  }
  if (data.stems) {
    const valid: Record<string, string> = {};
    for (const [stem, url] of Object.entries(data.stems)) {
      if (!CORE.has(stem)) throw new Error("Unexpected stem returned.");
      valid[stem] = previewSignedUrl(url, {
        kind: "stem", name: stem, parentId: split ? undefined : jobId,
      });
    }
    data.stems = valid;
  }
  if (split && (!Array.isArray(data.selected) || data.selected.length !== Object.keys(data.stems ?? {}).length ||
      new Set(data.selected).size !== data.selected.length ||
      data.selected.some(name => !CORE.has(name) || !data.stems?.[name]))) throw new Error("Invalid track selection.");
  return data;
}

export async function selectPreviewStems(jobId: string, selected: PreviewStem[], token: string, signal: AbortSignal) {
  if (!ID.test(jobId) || selected.some(name => !CORE.has(name)) || new Set(selected).size !== selected.length)
    throw new Error("Invalid track selection.");
  const {pending} = await call<{pending:boolean}>("/select-stems",token,signal,{jobId,stems:selected});
  if (typeof pending !== "boolean") throw new Error("Unexpected selection response.");
  const wait = AbortSignal.any([signal, AbortSignal.timeout(10 * 60 * 1000)]);
  while (!wait.aborted) {
    const data = await readPreviewStatus(jobId, token, wait, true);
    if (!pending || data.selectionStatus === "succeeded") {
      if (data.status !== "succeeded" || data.selected?.length !== selected.length ||
          selected.some(stem => !data.selected?.includes(stem))) {
        throw new Error("The track selection changed. Reload your private mix.");
      }
      return data;
    }
    if (data.selectionStatus === "failed") throw new Error("Separation could not finish. The original and previous tracks are still available.");
    await delay(2500,wait);
  }
  throw new Error("Separation is still waiting for the PC worker.");
}

export async function runWorkspacePreview(
  file: File,
  mode: WorkspaceMode,
  token: string,
  signal: AbortSignal,
  onProgress: (stage: string) => void,
): Promise<PreviewStatus> {
  const input = safeInput(file);
  onProgress("Preparing private upload…");
  const { jobId, uploadUrl } = await call<{ jobId: string; uploadUrl: string }>("/prepare", token, signal, input);
  if (!ID.test(jobId)) throw new Error("Unexpected Preview job.");
  const form = new FormData();
  form.append("cacheControl", "0");
  form.append("", file);
  onProgress("Uploading to private Preview storage…");
  const put = await fetch(previewSignedUrl(uploadUrl, {
    kind: "original", jobId, upload: true, extension: file.name.split(".").pop()?.toLowerCase(),
  }), {
    method: "PUT", body: form, credentials: "omit", redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
  });
  if (!put.ok) throw new Error(`Private upload failed (HTTP ${put.status}).`);
  await call("/submit", token, signal, { jobId, mode });
  return waitForPreview(jobId, mode, token, signal, onProgress);
}

export async function runCatalogPreview(
  link: string, token: string, signal: AbortSignal, onProgress: (stage: string) => void,
  onOriginalReady?: (status: PreviewStatus) => void,
): Promise<PreviewStatus> {
  const clean = link.trim();
  if (clean.length === 0 || clean.length > 512) throw new Error(UNVERIFIED_LINK);
  onProgress("Checking the exact source. No substitute will be used.");
  const { jobId } = await call<{ jobId: string }>("/catalog-import", token, signal, {url: clean});
  if (!ID.test(jobId)) throw new Error("Unexpected Preview job.");
  return waitForPreview(jobId, "quick", token, signal, onProgress, true, onOriginalReady);
}

async function waitForPreview(
  jobId: string, mode: WorkspaceMode, token: string, signal: AbortSignal,
  onProgress: (stage: string) => void, split = false,
  onOriginalReady?: (status: PreviewStatus) => void,
): Promise<PreviewStatus> {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(10 * 60 * 1000)]);
  let originalReported = false;
  while (!wait.aborted) {
    const data = await readPreviewStatus(jobId, token, wait, split);
    wait.throwIfAborted();
    // Catalog grants are published by source-ready only after hash verification
    // and upload. Polling may return a fresh signature for the same object.
    if (!originalReported && data.originalUrl && onOriginalReady) {
      originalReported = true;
      onOriginalReady(data);
    }
    if (data.status === "failed") throw new Error("The Preview worker could not finish this analysis.");
    if (data.status === "succeeded") {
      const a = data.analysis;
      if (!a || !Number.isFinite(a.durationSeconds) || a.durationSeconds <= 0 ||
          (mode === "stems" && Object.keys(data.stems ?? {}).length !== 4)) {
        throw new Error("The worker returned an incomplete result.");
      }
      return data;
    }
    onProgress(data.status === "running" ? "The worker is processing your file…" : "Waiting for the PC worker…");
    await delay(2500, wait);
  }
  throw new Error("Analysis is still unavailable. The PC may be asleep or the worker was interrupted.");
}

// Preview library is intentionally opt-in after the isolated migration is deployed.
export const PREVIEW_LIBRARY = WORKSPACE_PREVIEW && import.meta.env.VITE_WORKSPACE_LIBRARY === "true";
export type PreviewLibrarySection = {label: string; start: number; end: number};
export type PreviewLibraryEntry = {
  job_id: string; title: string; artist: string; sections: PreviewLibrarySection[];
  revision: number; updated_at: string; catalog: boolean; durationSeconds: number;
};

function libraryEntry(value: unknown): PreviewLibraryEntry {
  if (!value || typeof value !== "object") throw new Error("Invalid library response.");
  const item = value as PreviewLibraryEntry;
  if (typeof item.job_id !== "string" || !ID.test(item.job_id) || typeof item.title !== "string" || typeof item.artist !== "string" ||
      !Number.isInteger(item.revision) || item.revision < 1 || typeof item.catalog !== "boolean" ||
      typeof item.updated_at !== "string" || !Number.isFinite(item.durationSeconds) || item.durationSeconds <= 0 ||
      !Array.isArray(item.sections) || item.sections.some(section => !section || typeof section.label !== "string" ||
        !Number.isFinite(section.start) || !Number.isFinite(section.end) || section.start < 0 ||
        section.start >= section.end || section.end > item.durationSeconds + 0.001)) {
    throw new Error("Invalid library response.");
  }
  return item;
}

export async function listPreviewLibrary(token: string, signal: AbortSignal): Promise<PreviewLibraryEntry[]> {
  const values = await call<unknown>("/library-list", token, signal);
  if (!Array.isArray(values)) throw new Error("Invalid library response.");
  return values.map(libraryEntry);
}

export async function ensurePreviewLibrary(jobId: string, metadata: {title: string; artist: string}, token: string, signal: AbortSignal) {
  const data = libraryEntry(await call<unknown>("/library-ensure", token, signal, {jobId, data:metadata}));
  if (data.job_id !== jobId) throw new Error("Unexpected saved song.");
  return data;
}

export async function patchPreviewLibrary(entry: PreviewLibraryEntry, patch: {title?: string; artist?: string; sections?: PreviewLibrarySection[]}, token: string, signal: AbortSignal) {
  const data = libraryEntry(await call<unknown>("/library-patch", token, signal,
    {jobId:entry.job_id, data:{...patch, revision:entry.revision}}));
  if (data.job_id !== entry.job_id || data.revision !== entry.revision + 1) throw new Error("Unexpected saved song revision.");
  return data;
}

export async function removePreviewLibrary(entry: PreviewLibraryEntry, token: string, signal: AbortSignal) {
  const data = await call<{removed?: boolean}>("/library-remove", token, signal,
    {jobId:entry.job_id, data:{revision:entry.revision}});
  if (!data?.removed) throw new Error("Library removal was not confirmed.");
}
