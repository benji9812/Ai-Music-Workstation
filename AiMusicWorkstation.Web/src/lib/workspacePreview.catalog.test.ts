import { afterEach, describe, expect, it, vi } from "vitest";
import { runCatalogPreview, CATALOG_SAMPLE_URL, UNVERIFIED_LINK } from "./workspacePreview";

const JOB = "11111111-1111-1111-1111-111111111111";
const base = "https://oogttovmbltsdoysfqun.supabase.co/storage/v1/object/sign/";
afterEach(() => vi.unstubAllGlobals());

describe("verified catalog links", () => {
  it("uses only the catalog endpoint and status, never a browser upload", async () => {
    const originalUrl = base + "fixture/input.wav?token=fake";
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

  it("fails closed on a Spotify link without a verified matching asset", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({error:"exact_version_unverified"},{status:422}));
    vi.stubGlobal("fetch", fetch);
    await expect(runCatalogPreview("https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77",
      "fixture", new AbortController().signal, vi.fn())).rejects.toThrow(UNVERIFIED_LINK);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
