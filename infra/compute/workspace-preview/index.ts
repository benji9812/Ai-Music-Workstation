// Standalone disposable Edge endpoint. No npm imports or production configuration.
const ISOLATED_ORIGIN = "https://oogttovmbltsdoysfqun.supabase.co";
const CATALOG_KEY = "audius-gJx2lqp";
const CATALOG_LINK = "https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm";
const BUCKET = "aimw-workspace-preview";
const STEMS = ["vocals", "drums", "bass", "other"] as const;
const MAX_INPUT = 20 * 1024 * 1024;
const MAX_JSON = 128 * 1024;
const SIGNED_SECONDS = 180;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const WEB = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/;
const SPLIT_PREVIEW = /^https:\/\/ai-music-workstation-preview-probe-[a-z0-9-]+-aimusicworkstation\.vercel\.app$/;
const MIME: Record<string, readonly string[]> = {
  ".mp3": ["audio/mpeg", "audio/mp3"],
  ".wav": ["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"],
  ".m4a": ["audio/mp4", "audio/m4a", "audio/x-m4a"],
  ".mp4": ["audio/mp4"],
  ".flac": ["audio/flac", "audio/x-flac"],
  ".ogg": ["audio/ogg"],
  ".webm": ["audio/webm"],
};
const namedErrors: Record<string, number> = {
  denied: 403, bad_input: 400, not_found: 404, capacity: 429, conflict: 409,
  missing_upload: 409, stale_lease: 409, unavailable: 503,
};
type Config = {
  supabaseOrigin?: string;
  webOrigin?: string;
  catalogOrigin?: string;
  splitOrigin?: string;
  nextSplitOrigin?: string;
  anonKey?: string;
  roleKey?: string;
  workerDigest?: string;
};
type Values = Record<string, unknown>;
type Job = Values & {
  id: string;
  original_suffix: string;
  status: string;
  uploaded_at: string | null;
  completed_lease_id: string | null;
};

class Rejected extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}

function object(value: unknown): Values {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Rejected(400, "bad_input");
  }
  return value as Values;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) throw new Rejected(400, "bad_id");
  return value;
}

async function parseBounded(stream: ReadableStream<Uint8Array> | null, maximum: number): Promise<unknown> {
  if (!stream) return null;
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", {fatal: true});
  let text = "";
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maximum) {
        void reader.cancel().catch(() => undefined);
        throw new Rejected(413, "body_too_large");
      }
      text += decoder.decode(part.value, {stream: true});
    }
    text += decoder.decode();
    return text ? JSON.parse(text) : null;
  } finally { reader.releaseLock(); }
}

function finiteNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function normalizeAnalysis(value: unknown) {
  const x = object(value);
  if (!finiteNumber(x.durationSeconds, 0.1, 3600) ||
      !(x.bpm === null || finiteNumber(x.bpm, 1, 400)) ||
      !(x.key === null || (typeof x.key === "string" && /^[A-G][#b]? (?:major|minor)$/.test(x.key)))) {
    throw new Rejected(400, "bad_analysis");
  }
  const timeSignature = x.timeSignature ?? null;
  if (timeSignature !== null && (!finiteNumber(timeSignature, 1, 16) || !Number.isInteger(timeSignature))) {
    throw new Rejected(400, "bad_analysis");
  }
  const chords = x.chords ?? [];
  if (!Array.isArray(chords) || chords.length > 1000) throw new Rejected(400, "bad_analysis");
  const duration = x.durationSeconds;
  return {
    durationSeconds: duration, bpm: x.bpm, key: x.key, timeSignature,
    chords: chords.map((entry) => {
      const chord = object(entry);
      if (!finiteNumber(chord.time, 0, duration + 0.5) || typeof chord.chord !== "string" ||
          !/^[A-Za-z0-9 #b:/()+\u00b0\u00f8-]{1,24}$/.test(chord.chord)) {
        throw new Rejected(400, "bad_analysis");
      }
      return {time: chord.time, chord: chord.chord};
    }),
  };
}

function row(value: unknown): Job {
  if (!value) throw new Rejected(404, "not_found");
  const raw = object(value);
  if (typeof raw.error === "string") {
    throw new Rejected(namedErrors[raw.error] ?? 503, namedErrors[raw.error] ? raw.error : "unavailable");
  }
  if (typeof raw.id !== "string" || !ID.test(raw.id) ||
      typeof raw.original_suffix !== "string" || !Object.hasOwn(MIME, raw.original_suffix) ||
      !["uploading", "queued", "running", "succeeded", "failed"].includes(String(raw.status))) {
    throw new Rejected(503, "unavailable");
  }
  return raw as Job;
}

type StemName = typeof STEMS[number];
function stemList(value: unknown): StemName[] {
  if (!Array.isArray(value) || value.length > STEMS.length ||
      new Set(value).size !== value.length || value.some(s => !STEMS.includes(s)))
    throw new Rejected(400,"bad_input");
  return value as StemName[];
}
function inputPath(job: Job): string { return job.id + "/input" + job.original_suffix; }
function outputPath(job: Job, lease: string, stem: string): string {
  return job.id + "/" + id(lease) + "/" + stem + ".mp3";
}

function approvedWebOrigin(value: string) {
  return WEB.test(value) && value !== "https://project-0p9yf.vercel.app" &&
    value !== "https://ai-music-workstation.vercel.app";
}

// Exported factory permits fully local tests with an inert fetch without a Deno process.
export function makeHandler(config: Config, http: typeof fetch = fetch) {
  const origin = config.supabaseOrigin?.replace(/\/$/, "");
  const webOrigin = config.webOrigin ?? "";
  const catalogOrigin = approvedWebOrigin(config.catalogOrigin ?? "") ? config.catalogOrigin! : "";
  const splitOrigin = approvedWebOrigin(config.splitOrigin ?? "") ? config.splitOrigin! : "";
  // Permit the existing protected build and exactly one reviewed replacement
  // during the handoff. No branch/domain wildcard is used for requests.
  const nextSplitOrigin = config.nextSplitOrigin ?? "";
  const splitOrigins = [splitOrigin, SPLIT_PREVIEW.test(nextSplitOrigin) && approvedWebOrigin(nextSplitOrigin) ? nextSplitOrigin : ""]
    .filter(Boolean);
  const disabled = origin !== ISOLATED_ORIGIN || !approvedWebOrigin(webOrigin) ||
    !config.anonKey || !config.roleKey || !HEX64.test(config.workerDigest ?? "");
  const roleHeaders = {
    "apikey": config.roleKey ?? "",
    "Authorization": "Bearer " + (config.roleKey ?? ""),
    "Content-Type": "application/json",
  };

  function send(status: number, cors: string | false, value?: unknown) {
    return new Response(value === undefined ? null : JSON.stringify(value), {
      status,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "application/json",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Vary": "Origin",
        ...(cors ? {"Access-Control-Allow-Origin": cors} : {}),
      },
    });
  }

  async function backend(path: string, data: Values) {
    const response = await http(ISOLATED_ORIGIN + path, {
      method: "POST",
      body: JSON.stringify(data),
      headers: roleHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Rejected(503, "unavailable");
    return parseBounded(response.body, MAX_JSON);
  }

  function rpc(name: string, data: Values) {
    return backend("/rest/v1/rpc/aimw_wp_" + name, data);
  }

  async function signed(key: string, upload: boolean, expiresIn = SIGNED_SECONDS) {
    const suffix = "/object/" + (upload ? "upload/" : "") + "sign/" + BUCKET + "/" + key;
    const returned = object(await backend("/storage/v1" + suffix, upload ? {} : {expiresIn}));
    const path = upload ? returned.url : returned.signedURL;
    if (typeof path !== "string" || path.length > 8192) throw new Rejected(503, "unavailable");
    const link = new URL(path.startsWith("/object/") ? "/storage/v1" + path : path, ISOLATED_ORIGIN);
    if (link.origin !== ISOLATED_ORIGIN || link.username || link.password || link.hash ||
        link.pathname !== "/storage/v1" + suffix ||
        !link.searchParams.get("token") || link.searchParams.size !== 1) {
      throw new Rejected(503, "unavailable");
    }
    return link.href;
  }

  async function browserUser(req: Request) {
    const auth = req.headers.get("authorization");
    if (!auth || auth.length > 8192 || !/^Bearer [A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+$/.test(auth)) {
      throw new Rejected(401, "unauthorized");
    }
    const response = await http(ISOLATED_ORIGIN + "/auth/v1/user", {
      headers: {apikey: config.anonKey!, Authorization: auth},
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401 || response.status === 403) throw new Rejected(401, "unauthorized");
    if (!response.ok) throw new Rejected(503, "unavailable");
    const who = object(await parseBounded(response.body, MAX_JSON));
    if (typeof who.id !== "string" || !ID.test(who.id)) throw new Rejected(401, "unauthorized");
    if (await rpc("allowed", {p_owner: who.id}) !== true) throw new Rejected(403, "denied");
    return who.id;
  }

  async function worker(req: Request, action: string) {
    const token = req.headers.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    if (!token) throw new Rejected(401, "unauthorized");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    let diff = 0;
    for (let i = 0; i < digest.length; i++) {
      diff |= digest[i] ^ parseInt(config.workerDigest!.slice(i * 2, i * 2 + 2), 16);
    }
    if (diff !== 0) throw new Rejected(401, "unauthorized");
    if (action === "claim") {
      const maybe = await rpc("claim", {});
      if (!maybe) return send(204, false);
      const job = row(maybe);
      const mode = job.mode === "quick" || job.mode === "stems" ? job.mode : null;
      if (!mode) throw new Rejected(503, "unavailable");
      const leaseId = id(job.lease_id);
      if (job.parent_id) {
        const parentId = id(job.parent_id);
        return send(200, false, {jobId: job.id, leaseId, mode, parentId, requestedStems: stemList(job.requested_stems),
          inputUrl: await signed(parentId + "/input.wav", false, 300)});
      }
      if (job.source_key === CATALOG_KEY) {
        const input = job.uploaded_at
          ? {inputUrl: await signed(inputPath(job), false, 300)}
          : {originalUploadUrl: await signed(inputPath(job), true)};
        return send(200, false, {jobId: job.id, leaseId, mode, sourceKey: CATALOG_KEY, ...input});
      }
      return send(200, false, {
        jobId: job.id, leaseId, mode, inputUrl: await signed(inputPath(job), false, 300),
      });
    }
    const b = await readBody(req);
    const jobId = id(b.jobId), leaseId = id(b.leaseId);
    if (action === "source-ready") {
      const job = row(await rpc("catalog_uploaded", {p_id: jobId, p_lease: leaseId}));
      return send(200, false, {jobId, status: job.status});
    }
    if (action === "upload-stems") {
      const job = row(await rpc("lease", {p_id: jobId, p_lease: leaseId}));
      if (job.mode !== "stems") throw new Rejected(409, "conflict");
      const uploads = await Promise.all((job.parent_id ? stemList(job.requested_stems) : STEMS).map(async (stem) => [
        stem, {uploadUrl: await signed(outputPath(job, leaseId, stem), true)},
      ]));
      return send(200, false, {uploads: Object.fromEntries(uploads)});
    }
    const failed = b.failed === true;
    if (action === "finish-split") {
      const job = row(await rpc("finish_split", {p_id:jobId,p_lease:leaseId,p_failed:failed}));
      return send(200,false,{jobId,status:job.status});
    }
    const finished = row(await rpc("finish", {
      p_id: jobId, p_lease: leaseId, p_failed: failed,
      p_analysis: failed ? null : normalizeAnalysis(b.analysis),
    }));
    return send(200, false, {jobId, status: finished.status});
  }

  async function readBody(req: Request) {
    if (req.headers.get("content-type")?.split(";", 1)[0].toLowerCase() !== "application/json")
      throw new Rejected(415, "expected_json");
    try { return object(await parseBounded(req.body, MAX_JSON)); }
    catch (e) {
      if (e instanceof Rejected) throw e;
      throw new Rejected(400, "bad_input");
    }
  }

  return async function handle(req: Request) {
    const requestOrigin = req.headers.get("origin");
    const cors = requestOrigin && [webOrigin,catalogOrigin,...splitOrigins].includes(requestOrigin) ? requestOrigin : false;
    try {
      if (disabled) throw new Rejected(503, "unavailable");
      if (requestOrigin !== null && !cors) throw new Rejected(403, "origin_denied");
      const url = new URL(req.url);
      const action = url.pathname.split("/").at(-1) ?? "";
      const method = ({
        prepare: "POST", submit: "POST", status: "GET", asset: "GET", catalog: "POST",
        claim: "POST", finish: "POST", "upload-stems": "POST", "source-ready": "POST",
        "catalog-import": "POST", "split-status": "GET", "select-stems": "POST", "finish-split": "POST",
        "library-list": "GET", "library-ensure": "POST", "library-patch": "POST", "library-remove": "POST",
      } as Record<string, string>)[action];
      if (!method || !["POST", "GET"].includes(method)) throw new Rejected(404, "not_found");
      if (req.method === "OPTIONS" && cors) {
        return new Response(null, {status: 204, headers: {
          "Access-Control-Allow-Origin": cors,
          "Access-Control-Allow-Methods": method + ", OPTIONS",
          "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
          "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
          "Cache-Control": "no-store",
        }});
      }
      if (req.method !== method) throw new Rejected(405, "method_not_allowed");
      if (["claim", "finish", "upload-stems", "source-ready", "finish-split"].includes(action)) {
        if (requestOrigin !== null) throw new Rejected(403, "worker_only");
        return await worker(req, action);
      }

      const owner = await browserUser(req);
      if (["library-list","library-ensure","library-patch","library-remove"].includes(action)) {
        if (!requestOrigin || ![webOrigin, ...splitOrigins].includes(requestOrigin)) throw new Rejected(403,"origin_denied");
        const operation = action.slice("library-".length);
        const b = operation === "list" ? {} : await readBody(req);
        const result = await rpc("library", {
          p_owner: owner, p_action: operation, p_id: operation === "list" ? null : id(b.jobId),
          p_data: operation === "list" ? {} : object(b.data),
        });
        if (operation === "list" && Array.isArray(result)) return send(200,cors,result);
        const value = object(result);
        if (typeof value.error === "string")
          throw new Rejected(namedErrors[value.error] ?? 503, namedErrors[value.error] ? value.error : "unavailable");
        return send(200,cors,value);
      }
      if (["catalog-import","split-status","select-stems"].includes(action)) {
        if (!requestOrigin || !splitOrigins.includes(requestOrigin)) throw new Rejected(403,"origin_denied");
        if (action === "catalog-import") {
          const b = await readBody(req);
          if (b.url !== CATALOG_LINK) throw new Rejected(422,"exact_version_unverified");
          const job = row(await rpc("prepare_split",{p_owner:owner}));
          return send(200,cors,{jobId:job.id,status:job.status});
        }
        if (action === "select-stems") {
          const b = await readBody(req);
          const change = object(await rpc("select_split",{p_owner:owner,p_id:id(b.jobId),p_stems:stemList(b.stems)}));
          if (typeof change.error === "string")
            throw new Rejected(namedErrors[change.error] ?? 503, namedErrors[change.error] ? change.error : "unavailable");
          if (typeof change.pending !== "boolean") throw new Rejected(503,"unavailable");
          return send(200,cors,{pending:change.pending});
        }
        const job = row(await rpc("split_state",{p_owner:owner,p_id:id(url.searchParams.get("jobId"))}));
        const selected = stemList(job.visible_stems);
        const cached = object(job.cached_assets);
        const stems = Object.fromEntries(await Promise.all(selected.map(async stem => {
          const key = cached[stem];
          if (typeof key !== "string") throw new Rejected(503,"unavailable");
          const [assetId,leaseId,file,...rest] = key.split("/");
          if (rest.length || file !== stem + ".mp3") throw new Rejected(503,"unavailable");
          return [stem,await signed(id(assetId)+"/"+id(leaseId)+"/"+file,false)];
        })));
        return send(200,cors,{jobId:job.id,status:job.status,
          ...(job.uploaded_at ? {originalUrl:await signed(inputPath(job),false)} : {}),
          analysis:job.status === "succeeded" ? job.analysis : null,stems, selected,
          selectionStatus:job.selection_status ?? null});
      }
      if (action === "catalog") {
        if (!catalogOrigin || requestOrigin !== catalogOrigin) throw new Rejected(403, "origin_denied");
        const b = await readBody(req);
        if (typeof b.url !== "string" || b.url !== CATALOG_LINK) {
          throw new Rejected(422, "exact_version_unverified");
        }
        const job = row(await rpc("prepare_catalog", {p_owner: owner}));
        return send(200, cors, {jobId: job.id, status: job.status});
      }
      if (action === "prepare") {
        const b = await readBody(req);
        if (typeof b.name !== "string" || b.name.length > 255 || /[/\\\x00-\x1f]/.test(b.name) ||
            !finiteNumber(b.sizeBytes, 1, MAX_INPUT) || !Number.isInteger(b.sizeBytes) ||
            typeof b.mimeType !== "string" || b.mimeType.length > 64) {
          throw new Rejected(400, "bad_file");
        }
        const suffix = (/\.[A-Za-z0-9]+$/.exec(b.name)?.[0] ?? "").toLowerCase();
        if (!Object.hasOwn(MIME, suffix) || (b.mimeType !== "" && !MIME[suffix].includes(b.mimeType))) {
          throw new Rejected(415, "unsupported_audio");
        }
        const job = row(await rpc("prepare", {p_owner: owner, p_suffix: suffix, p_size: b.sizeBytes}));
        return send(200, cors, {jobId: job.id, uploadUrl: await signed(inputPath(job), true)});
      }
      if (action === "submit") {
        const b = await readBody(req);
        if (b.mode !== "quick" && b.mode !== "stems") throw new Rejected(400, "bad_mode");
        const job = row(await rpc("submit", {p_owner: owner, p_id: id(b.jobId), p_mode: b.mode}));
        return send(200, cors, {jobId: job.id, status: job.status});
      }

      const job = row(await rpc("status", {p_owner: owner, p_id: id(url.searchParams.get("jobId"))}));
      const lease = job.status === "succeeded" ? job.completed_lease_id : null;
      if (action === "asset") {
        const kind = url.searchParams.get("kind");
        if (kind === "original" && job.uploaded_at) {
          return send(200, cors, {url: await signed(inputPath(job), false)});
        }
        if (lease && job.mode === "stems" && STEMS.some((stem) => stem === kind) && kind !== null) {
          return send(200, cors, {url: await signed(outputPath(job, lease, kind), false)});
        }
        throw new Rejected(404, "not_found");
      }
      const fields: Values = {
        jobId: job.id,
        status: job.status,
        analysis: job.status === "succeeded" ? job.analysis : null,
      };
      // Only status of a confirmed job returns short-lived asset grants.
      const [original, stems] = await Promise.all([
        job.uploaded_at ? signed(inputPath(job), false) : undefined,
        lease && job.mode === "stems" ? Promise.all(STEMS.map(async (stem) => [
          stem, await signed(outputPath(job, lease, stem), false),
        ])) : undefined,
      ]);
      if (original) fields.originalUrl = original;
      if (stems) fields.stems = Object.fromEntries(stems);
      return send(200, cors, fields);
    } catch (e) {
      if (e instanceof Rejected) return send(e.status, cors, {error: e.code});
      return send(503, cors, {error: "unavailable"});
    }
  };
}

declare const Deno: {
  env: {get(name: string): string | undefined};
  serve(handler: (req: Request) => Promise<Response>): void;
};
if (typeof Deno !== "undefined") {
  Deno.serve(makeHandler({
    supabaseOrigin: Deno.env.get("SUPABASE_URL"),
    webOrigin: Deno.env.get("AIMW_WORKSPACE_WEB_ORIGIN") ?? "__WEB_ORIGIN__",
    catalogOrigin: Deno.env.get("AIMW_WORKSPACE_CATALOG_ORIGIN") ?? "__CATALOG_ORIGIN__",
    splitOrigin: Deno.env.get("AIMW_WORKSPACE_SPLIT_ORIGIN") ?? "__SPLIT_ORIGIN__",
    nextSplitOrigin: Deno.env.get("AIMW_WORKSPACE_NEXT_SPLIT_ORIGIN"),
    anonKey: Deno.env.get("SUPABASE_ANON_KEY"),
    roleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),
    workerDigest: Deno.env.get("AIMW_WORKSPACE_WORKER_SHA256") ?? "__WORKER_DIGEST__",
  }));
}
