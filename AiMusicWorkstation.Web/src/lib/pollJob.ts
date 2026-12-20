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
  onProgress: (status: JobStatus<T>) => void;
  timeoutMs?: number;
}): Promise<JobStatus<T>> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error("Timed out checking import status. You can resume the same job.")), timeoutMs);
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
        if (retries === retryDelays.length) throw new Error("Connection lost. Resume to check the same import job.");
        await delay(retryDelays[retries++], scope);
        continue;
      }
      scope.throwIfAborted();
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new Error("Not authorized to check this import. Check your sign-in.");
        }
        throw new Error(`Could not check import status (HTTP ${response.status}).`);
      }
      const status: JobStatus<T> = await response.json();
      scope.throwIfAborted();
      if (!status || typeof status.status !== "string") throw new Error("Invalid import status response.");
      retries = 0;
      onProgress(status);
      if (terminal.has(status.status)) return status;
      await delay(2000, scope);
    }
  } finally {
    clearTimeout(timer);
  }
}
