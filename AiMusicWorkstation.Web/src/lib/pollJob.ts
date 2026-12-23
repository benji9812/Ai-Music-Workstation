export type JobStatus<T> = {
  status: string;
  stage?: string;
  progress?: number;
  result?: T;
  error?: string;
};

const terminal = new Set(["done", "error", "cancelled", "canceled", "failed"]);
const retryDelays = [2000, 4000, 8000];

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

export async function pollJob<T>({ request, signal, onProgress, timeoutMs = 10 * 60 * 1000 }: {
  request: (signal: AbortSignal) => Promise<Response>;
  signal: AbortSignal;
  onProgress?: (status: JobStatus<T>) => void;
  timeoutMs?: number;
}): Promise<JobStatus<T>> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error("Timed out waiting for analysis.")), timeoutMs);
  const scope = AbortSignal.any([signal, timeout.signal]);
  let retries = 0;
  try {
    while (true) {
      scope.throwIfAborted();
      let response: Response;
      try {
        response = await request(scope);
      } catch {
        scope.throwIfAborted();
        if (retries === retryDelays.length) throw new Error("Connection lost while checking analysis.");
        await delay(retryDelays[retries++], scope);
        continue;
      }
      scope.throwIfAborted();
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new Error("Not authorized to check this job. Check your sign-in.");
        }
        throw new Error(`Could not check job status (HTTP ${response.status}).`);
      }
      const status: JobStatus<T> = await response.json();
      scope.throwIfAborted();
      if (!status || typeof status.status !== "string") throw new Error("Invalid job status response.");
      retries = 0;
      onProgress?.(status);
      if (terminal.has(status.status)) return status;
      await delay(2000, scope);
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function runAnalysisJob<T>(
  request: (url: string, options: RequestInit) => Promise<Response>,
  api: string,
  kind: "lyrics" | "structure",
  payload: object,
  signal: AbortSignal,
): Promise<T> {
  const route = kind === "lyrics" ? "import/start-lyrics-job" : "analysis/start-structure-job";
  const startSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const response = await request(api + "/api/" + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: startSignal,
  });
  if (!response.ok) throw new Error("Analysis unavailable.");
  const start = await response.json();
  startSignal.throwIfAborted();
  if (start?.status !== "started" || typeof start.job_id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(start.job_id)) throw new Error("Analysis unavailable.");

  const status = await pollJob<T>({
    request: scope => request(api + "/api/import/status/" + start.job_id, { signal: scope }),
    signal,
    timeoutMs: 120000,
  });
  signal.throwIfAborted();
  if (status.status !== "done" || !status.result) throw new Error("Analysis failed.");
  return status.result;
}
