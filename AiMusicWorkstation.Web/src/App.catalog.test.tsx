// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { CATALOG_SAMPLE_URL, UNVERIFIED_LINK } from "./lib/workspacePreview";

const TestAudioContext = vi.hoisted(() => {
  class TestAudioContext {
    createGain() { return { gain: { value: 1 }, connect: vi.fn() }; }
    createMediaElementSource() { return { connect: (gain: GainNode) => gain }; }
  }
  vi.stubGlobal("AudioContext", TestAudioContext);
  return TestAudioContext;
});
const auth = vi.hoisted(() => {
  return {session:{user:{id:"strict-preview-test"},access_token:"test-only"}, initialized:true,
    initialize:async()=>()=>{}, signOut:async()=>{}};
});
vi.mock("./store/authStore", () => ({useAuthStore:()=>auth}));
vi.mock("./lib/supabaseClient", () => ({supabase:{auth:{getSession:async()=>({data:{session:auth.session}})}}}));
vi.mock("./lib/workspacePreview", async importOriginal => ({
  ...await importOriginal<typeof import("./lib/workspacePreview")>(), WORKSPACE_PREVIEW:true, STRICT_LINK_PREVIEW:true, PREVIEW_LIBRARY:false,
}));
vi.mock("./lib/pitch", () => ({
  createPitchBus: () => ({ setPitch: vi.fn(), resume: async () => {}, dispose: vi.fn(), input: {} }),
}));
vi.mock("@vercel/speed-insights/react", () => ({ SpeedInsights: () => null }));

beforeEach(() => {
  vi.stubGlobal("AudioContext", TestAudioContext);
  window.history.replaceState({}, "", "/app");
  vi.spyOn(HTMLMediaElement.prototype,"pause").mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype,"load").mockImplementation(()=>{});
});
afterEach(() => {cleanup();vi.unstubAllGlobals();vi.restoreAllMocks();});

describe("strict Vercel Preview entry point", () => {
  it("does not display a now-playing track or offer files for a rejected URL", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({error:"exact_version_unverified"},{status:422}));
    vi.stubGlobal("fetch",fetch);
    const {container} = render(<App />);
    fireEvent.change(screen.getByLabelText("Paste music link"),{target:{value:"https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77"}});
    fireEvent.click(screen.getByRole("button",{name:"Verify and import original"}));
    expect((await screen.findByRole("alert")).textContent).toContain(UNVERIFIED_LINK);
    expect(screen.queryByText("NOW PLAYING")).toBeNull();
    expect(container.querySelector("input[type=file]")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  const jobId = "11111111-1111-1111-1111-111111111111";
  const originalUrl = "https://oogttovmbltsdoysfqun.supabase.co/storage/v1/object/sign/aimw-workspace-preview/" + jobId + "/input.wav?token=fixture";
  const running = { jobId, status: "running", originalUrl, stems: {}, selected: [] };

  it("plays the verified original during analysis without resetting media on completion", async () => {
    let finish!: (response: Response) => void;
    const completion = new Promise<Response>(resolve => { finish = resolve; });
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ jobId, status: "queued" }))
      .mockResolvedValueOnce(Response.json(running))
      .mockReturnValueOnce(completion);
    vi.stubGlobal("fetch", fetch);
    const mediaSrc = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Use approved Audius sample" }));
    fireEvent.click(screen.getByRole("button", { name: "Verify and import original" }));
    expect(await screen.findByText("Original ready. Quick analysis is running…")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "Vocals" })).toBeNull();
    expect(mediaSrc).toHaveBeenCalledWith(originalUrl);
    const audio = mediaSrc.mock.contexts[0] as HTMLAudioElement;
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
    expect(play).toHaveBeenCalledOnce();
    audio.currentTime = 7;

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3), { timeout: 3500 });
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    pause.mockClear();
    mediaSrc.mockClear();
    await act(async () => finish(Response.json({
      ...running, status: "succeeded", originalUrl: originalUrl.replace("fixture", "renewed"),
      analysis: { durationSeconds: 36.5, bpm: 120, key: "C minor", chords: [] },
    })));
    expect(await screen.findByRole("checkbox", { name: "Vocals" })).toBeTruthy();
    expect(screen.queryByText("Original ready. Quick analysis is running…")).toBeNull();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(audio.currentTime).toBe(7);
    expect(mediaSrc).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
  }, 8000);

  it("keeps verified audio playable when analysis fails", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ jobId, status: "queued" }))
      .mockResolvedValueOnce(Response.json({ ...running, status: "failed" })));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Use approved Audius sample" }));
    fireEvent.click(screen.getByRole("button", { name: "Verify and import original" }));
    expect((await screen.findByRole("alert")).textContent).toContain("The verified original remains playable");
    expect(screen.getByRole("button", { name: "Load private original" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Play" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("checkbox", { name: "Vocals" })).toBeNull();
  });

  it("allows another import while the previous analysis is still running", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ jobId, status: "queued" }))
      .mockResolvedValueOnce(Response.json(running))
      .mockResolvedValueOnce(Response.json({error: "exact_version_unverified"}, {status: 422}));
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Use approved Audius sample" }));
    fireEvent.click(screen.getByRole("button", { name: "Verify and import original" }));
    await screen.findByText("Original ready. Quick analysis is running…");
    fireEvent.click(screen.getByRole("button", {name: /Import new/}));
    fireEvent.change(screen.getByLabelText("Paste music link"), { target: {value: "https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77"} });
    fireEvent.click(screen.getByRole("button", { name: "Verify and import original" }));
    expect((await screen.findByRole("alert")).textContent).toContain(UNVERIFIED_LINK);
    expect(screen.queryByText("NOW PLAYING")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("loads the original, vocals, bass, neither, then cached vocals", async () => {
    const jobId = "11111111-1111-1111-1111-111111111111";
    const originalUrl = "https://oogttovmbltsdoysfqun.supabase.co/storage/v1/object/sign/aimw-workspace-preview/" + jobId + "/input.wav?token=fake";
    const voice = originalUrl.replace("input.wav", jobId + "/vocals.mp3");
    const bass = voice.replace("vocals.mp3", "bass.mp3");
    const result = {jobId,status:"succeeded",originalUrl,stems:{},selected:[],
      analysis:{durationSeconds:36.5,bpm:120,key:"C minor",chords:[]}};
    let finishSelection!: (response: Response) => void;
    const pendingSelection = new Promise<Response>(resolve => { finishSelection = resolve; });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({jobId,status:"queued"}))
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(Response.json({pending:true}))
      .mockResolvedValueOnce(Response.json({...result,stems:{vocals:voice},selected:["vocals"],selectionStatus:"succeeded"}))
      .mockResolvedValueOnce(Response.json({pending:true}))
      .mockReturnValueOnce(pendingSelection)
      .mockResolvedValueOnce(Response.json({pending:false}))
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(Response.json({pending:false}))
      .mockResolvedValueOnce(Response.json({...result,stems:{vocals:voice},selected:["vocals"]}));
    vi.stubGlobal("fetch",fetch);
    const mediaSrc = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button",{name:"Use approved Audius sample"}));
    expect((screen.getByLabelText("Paste music link") as HTMLInputElement).value).toBe(CATALOG_SAMPLE_URL);
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Verify and import original"})));
    expect(await screen.findByText("NOW PLAYING")).toBeTruthy();
    expect(screen.queryByRole("button",{name:"Load private stems"})).toBeNull();
    expect(screen.getByRole("button",{name:"Load private original"})).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
    const original = mediaSrc.mock.contexts[0] as HTMLAudioElement;
    original.currentTime = 7;
    fireEvent.click(screen.getByRole("checkbox",{name:"Vocals"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    expect(await screen.findByRole("button",{name:"Load private stems"})).toBeTruthy();
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({jobId,stems:["vocals"]});
    const vocalAudio = mediaSrc.mock.contexts[mediaSrc.mock.calls.findIndex(([url]) => url === voice)] as HTMLAudioElement;
    expect(vocalAudio.currentTime).toBe(7);
    vocalAudio.currentTime = 12;
    fireEvent.change(screen.getByRole("slider", {name: "vocals volume"}), {target: {value: "43"}});
    fireEvent.click(screen.getByRole("button", {name: "Mute vocals"}));
    fireEvent.click(screen.getByRole("checkbox",{name:"Bass"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(6));
    expect(JSON.parse(fetch.mock.calls[4][1].body)).toEqual({jobId,stems:["vocals","bass"]});
    // Playback and mixer changes while the worker is busy must not be overwritten.
    vocalAudio.currentTime = 14;
    fireEvent.change(screen.getByRole("slider", {name: "vocals volume"}), {target: {value: "55"}});
    fireEvent.click(screen.getByRole("button", {name: "Solo vocals"}));
    await act(async () => finishSelection(Response.json({
      ...result, stems: {vocals: voice, bass}, selected: ["vocals", "bass"], selectionStatus: "succeeded",
    })));
    const bassAudio = mediaSrc.mock.contexts[mediaSrc.mock.calls.findIndex(([url]) => url === bass)] as HTMLAudioElement;
    expect(vocalAudio.currentTime).toBe(14);
    expect(bassAudio.currentTime).toBe(14);
    expect((screen.getByRole("slider", {name: "vocals volume"}) as HTMLInputElement).value).toBe("55");
    expect(screen.getByRole("button", {name: "Mute vocals"}).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", {name: "Solo vocals"}).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("slider", {name: "bass volume"}) as HTMLInputElement).value).toBe("80");
    expect(screen.getByRole("button", {name: "Mute bass"}).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", {name: "Solo bass"}));
    fireEvent.click(screen.getByRole("checkbox",{name:"Bass"}));
    fireEvent.click(screen.getByRole("checkbox",{name:"Vocals"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    await waitFor(()=>expect(screen.queryByRole("button",{name:"Load private stems"})).toBeNull());
    expect(JSON.parse(fetch.mock.calls[6][1].body)).toEqual({jobId,stems:[]});
    expect(original.currentTime).toBe(14);
    fireEvent.click(screen.getByRole("checkbox",{name:"Vocals"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    expect(JSON.parse(fetch.mock.calls[8][1].body)).toEqual({jobId,stems:["vocals"]});
    expect(await screen.findByRole("button",{name:"Load private stems"})).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(vocalAudio.currentTime).toBe(14);
    expect((screen.getByRole("slider", {name: "vocals volume"}) as HTMLInputElement).value).toBe("80");
    expect(screen.getByRole("button", {name: "Mute vocals"}).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("button", {name: "Solo vocals"}).getAttribute("aria-pressed")).toBe("false");

    const previous = auth.session.user.id;
    try {
      auth.session.user.id = "second-test-user";
      view.rerender(<App />);
      expect(screen.queryByText("NOW PLAYING")).toBeNull();
      expect(screen.queryByRole("button",{name:"Load private stems"})).toBeNull();
    } finally {
      auth.session.user.id = previous;
    }
  });
});
