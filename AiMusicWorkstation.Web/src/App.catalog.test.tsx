// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { CATALOG_SAMPLE_URL, UNVERIFIED_LINK } from "./lib/workspacePreview";

const auth = vi.hoisted(() => {
  vi.stubGlobal("AudioContext", class {});
  return {session:{user:{id:"strict-preview-test"},access_token:"test-only"}, initialized:true,
    initialize:async()=>()=>{}, signOut:async()=>{}};
});
vi.mock("./store/authStore", () => ({useAuthStore:()=>auth}));
vi.mock("./lib/supabaseClient", () => ({supabase:{auth:{getSession:async()=>({data:{session:auth.session}})}}}));
vi.mock("./lib/workspacePreview", async importOriginal => ({
  ...await importOriginal<typeof import("./lib/workspacePreview")>(), WORKSPACE_PREVIEW:true, STRICT_LINK_PREVIEW:true,
}));
vi.mock("@vercel/speed-insights/react", () => ({ SpeedInsights: () => null }));
vi.mock("tone", () => ({
  PitchShift: class {},
  getContext: () => ({ rawContext: {} }),
  start: async () => {},
}));

beforeEach(() => {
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

  it("loads the original, vocals, bass, neither, then cached vocals", async () => {
    const jobId = "11111111-1111-1111-1111-111111111111";
    const originalUrl = "https://oogttovmbltsdoysfqun.supabase.co/storage/v1/object/sign/aimw-workspace-preview/" + jobId + "/input.wav?token=fake";
    const voice = originalUrl.replace("input.wav", jobId + "/vocals.mp3");
    const bass = voice.replace("vocals.mp3", "bass.mp3");
    const result = {jobId,status:"succeeded",originalUrl,stems:{},selected:[],
      analysis:{durationSeconds:36.5,bpm:120,key:"C minor",chords:[]}};
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({jobId,status:"queued"}))
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(Response.json({pending:true}))
      .mockResolvedValueOnce(Response.json({...result,stems:{vocals:voice},selected:["vocals"],selectionStatus:"succeeded"}))
      .mockResolvedValueOnce(Response.json({pending:true}))
      .mockResolvedValueOnce(Response.json({...result,stems:{vocals:voice,bass},selected:["vocals","bass"],selectionStatus:"succeeded"}))
      .mockResolvedValueOnce(Response.json({pending:false}))
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(Response.json({pending:false}))
      .mockResolvedValueOnce(Response.json({...result,stems:{vocals:voice},selected:["vocals"]}));
    vi.stubGlobal("fetch",fetch);
    const view = render(<App />);
    fireEvent.click(screen.getByRole("button",{name:"Use approved Audius sample"}));
    expect((screen.getByLabelText("Paste music link") as HTMLInputElement).value).toBe(CATALOG_SAMPLE_URL);
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Verify and import original"})));
    expect(await screen.findByText("NOW PLAYING")).toBeTruthy();
    expect(screen.queryByRole("button",{name:"Load private stems"})).toBeNull();
    expect(screen.getByRole("button",{name:"Load private original"})).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("checkbox",{name:"Vocals"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    expect(await screen.findByRole("button",{name:"Load private stems"})).toBeTruthy();
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({jobId,stems:["vocals"]});
    fireEvent.click(screen.getByRole("checkbox",{name:"Bass"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    expect(JSON.parse(fetch.mock.calls[4][1].body)).toEqual({jobId,stems:["vocals","bass"]});
    fireEvent.click(screen.getByRole("checkbox",{name:"Bass"}));
    fireEvent.click(screen.getByRole("checkbox",{name:"Vocals"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    await waitFor(()=>expect(screen.queryByRole("button",{name:"Load private stems"})).toBeNull());
    expect(JSON.parse(fetch.mock.calls[6][1].body)).toEqual({jobId,stems:[]});
    fireEvent.click(screen.getByRole("checkbox",{name:"Vocals"}));
    await act(async()=>fireEvent.click(screen.getByRole("button",{name:"Apply track selection"})));
    expect(JSON.parse(fetch.mock.calls[8][1].body)).toEqual({jobId,stems:["vocals"]});
    expect(await screen.findByRole("button",{name:"Load private stems"})).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(10);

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
