import { afterEach, describe, expect, it, vi } from "vitest";
import { pollJob, runAnalysisJob } from "./pollJob";

afterEach(() => vi.useRealTimers());
const json = (data: unknown) => new Response(JSON.stringify(data));

describe("analysis job status", () => {
  it("waits for the previous response before scheduling another status request", async () => {
    vi.useFakeTimers();
    let finish!: (response: Response) => void;
    const request = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(json({ status: "done", result: { bpm: 120 } }));
    const polling = pollJob({ request, signal: new AbortController().signal, onProgress: vi.fn() });
    await vi.advanceTimersByTimeAsync(5000);
    expect(request).toHaveBeenCalledTimes(1);
    finish(json({ status: "running" }));
    await vi.advanceTimersByTimeAsync(2000);
    await expect(polling).resolves.toMatchObject({ status: "done" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("uses 2/4/8 second retries for network errors without starting a new job", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    const outcome = pollJob({ request, signal: new AbortController().signal, onProgress: vi.fn() })
      .catch(error => error);
    for (const [i, delay] of [2000, 4000, 8000].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(request).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(i + 2);
    }
    expect(await outcome).toMatchObject({ message: expect.stringContaining("Connection lost") });
  });

  it("does not retry forbidden status or parse its response body", async () => {
    const response = new Response("not JSON", { status: 403 });
    const parse = vi.spyOn(response, "json");
    const request = vi.fn().mockResolvedValue(response);
    await expect(pollJob({ request, signal: new AbortController().signal, onProgress: vi.fn() }))
      .rejects.toThrow("Not authorized");
    expect(parse).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale response after cancellation", async () => {
    const controller = new AbortController();
    let finish!: (response: Response) => void;
    const onProgress = vi.fn();
    const request = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
    const check = expect(pollJob({ request, signal: controller.signal, onProgress }))
      .rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    finish(json({ status: "done" }));
    await check;
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("enforces a total time limit on a stalled request", async () => {
    vi.useFakeTimers();
    const request = (signal: AbortSignal) => new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const check = expect(pollJob({ request, signal: new AbortController().signal, onProgress: vi.fn(), timeoutMs: 2000 }))
      .rejects.toThrow("Timed out");
    await vi.advanceTimersByTimeAsync(2000);
    await check;
  });
});

describe("optional analysis requests", () => {
  it("does not poll on a missing or invalid job ID", async () => {
    const request = vi.fn().mockResolvedValueOnce(json({status:"started", job_id:"../other"}));
    await expect(runAnalysisJob(request, "", "structure", {}, new AbortController().signal))
      .rejects.toThrow("unavailable");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("starts lyrics once and only polls the returned job", async () => {
    const request = vi.fn().mockResolvedValueOnce(json({status:"started", job_id:"job-1"}))
      .mockResolvedValueOnce(json({status:"done", result:{lyrics:[]}}));
    await expect(runAnalysisJob(request, "", "lyrics", {}, new AbortController().signal))
      .resolves.toEqual({lyrics:[]});
    expect(request.mock.calls.map(call => call[0])).toEqual([
      "/api/import/start-lyrics-job", "/api/import/status/job-1",
    ]);
  });
});
