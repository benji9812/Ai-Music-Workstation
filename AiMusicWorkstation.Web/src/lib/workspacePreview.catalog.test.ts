import { afterEach, describe, expect, it, vi } from "vitest";
import { runCatalogPreview, runWorkspacePreview, readPreviewStatus, selectPreviewStems, CATALOG_SAMPLE_URL, UNVERIFIED_LINK } from "./workspacePreview";

const JOB = "11111111-1111-1111-1111-111111111111";
const base = "https://oogttovmbltsdoysfqun.supabase.co/storage/v1/object/sign/aimw-workspace-preview/";
afterEach(() => vi.unstubAllGlobals());

describe("verified catalog links", () => {
  it("uses only the catalog endpoint and status, never a browser upload", async () => {
    const originalUrl = base + JOB + "/input.wav?token=fake";
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({jobId:JOB,status:"queued"}))
      .mockResolvedValueOnce(Response.json({jobId:JOB,status:"succeeded",
        analysis:{durationSeconds:36,bpm:120,key:"C minor"},originalUrl,stems:{},selected:[]}));
    vi.stubGlobal("fetch", fetch);
    const result = await runCatalogPreview(CATALOG_SAMPLE_URL, "fixture", new AbortController().signal, vi.fn());
    expect(result.stems).toEqual({});
    expect(result.originalUrl).toBe(originalUrl);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toMatch(/\/catalog-import$/);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({url:CATALOG_SAMPLE_URL});
    expect(fetch.mock.calls[1][0]).toMatch(/\/split-status\?jobId=/);
  });

  it("does not report a private grant for another job as ready during analysis", async () => {
    const onReady = vi.fn();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({jobId: JOB, status: "queued"}))
      .mockResolvedValueOnce(Response.json({
        jobId: JOB, status: "running", selected: [], stems: {},
        originalUrl: base + "22222222-2222-2222-2222-222222222222/input.wav?token=fixture",
      })));
    await expect(runCatalogPreview(CATALOG_SAMPLE_URL, "fixture", new AbortController().signal,
      vi.fn(), onReady)).rejects.toThrow("private audio URL");
    expect(onReady).not.toHaveBeenCalled();
  });

  it("fails closed on a Spotify link without a verified matching asset", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({error:"exact_version_unverified"},{status:422}));
    vi.stubGlobal("fetch", fetch);
    await expect(runCatalogPreview("https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77",
      "fixture", new AbortController().signal, vi.fn())).rejects.toThrow(UNVERIFIED_LINK);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("private audio grants", () => {
  const other = "22222222-2222-2222-2222-222222222222";
  const original = base + JOB + "/input.wav?token=test";
  const signal = new AbortController().signal;

  it.each([
    undefined, original.replace(JOB, other), original.replace("input.wav", "input.mp3"),
    original.replace("aimw-workspace-preview", "other"), original + "&token=extra",
    original.replace(JOB, "foreign/../" + JOB), original.replace("input.wav", "metadata.json"),
  ])("rejects a missing or misdirected original grant", async originalUrl => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      jobId: JOB, status: "succeeded", originalUrl, selected: [], stems: {},
    })));
    await expect(readPreviewStatus(JOB, "fixture", signal, true)).rejects.toThrow("private audio URL");
  });

  it("does not send a file to another job or a different extension", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({
      jobId: JOB, uploadUrl: original.replace("object/sign", "object/upload/sign").replace(JOB, other),
    }));
    vi.stubGlobal("fetch", fetch);
    await expect(runWorkspacePreview(new File(["test"], "song.wav"), "quick", "fixture", signal, vi.fn()))
      .rejects.toThrow("private audio URL");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects the wrong instrument even when a lease and signature are present", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      jobId: JOB, status: "succeeded", originalUrl: original, selected: ["bass"],
      stems: {bass: base + other + "/" + JOB + "/vocals.mp3?token=test"},
    })));
    await expect(readPreviewStatus(JOB, "fixture", signal, true)).rejects.toThrow("private audio URL");
  });

  it("does not display another tab's selection as a successful update", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({pending:false}))
      .mockResolvedValueOnce(Response.json({
        jobId: JOB, status: "succeeded", originalUrl: original, selected: [], stems: {},
      })));
    await expect(selectPreviewStems(JOB, ["bass"], "fixture", signal)).rejects.toThrow("selection changed");
  });
});
