// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import type {PreviewLibraryEntry} from "./lib/workspacePreview";

const auth = vi.hoisted(() => {
  class TestAudioContext {
    createGain() {return {gain:{value:1},connect:vi.fn()};}
    createMediaElementSource() {return {connect: (gain: GainNode) => gain};}
  }
  vi.stubGlobal("AudioContext",TestAudioContext);
  return {session:{user:{id:"owner-a"},access_token:"owner-a"},initialized:true,
    initialize:async()=>()=>{}, signOut:vi.fn(async()=>{})};
});
vi.mock("./store/authStore",()=>({useAuthStore:()=>auth}));
vi.mock("./lib/supabaseClient",()=>({supabase:{auth:{getSession:async()=>({data:{session:auth.session}})}}}));
vi.mock("./lib/workspacePreview",async importOriginal=>({
  ...await importOriginal<typeof import("./lib/workspacePreview")>(),WORKSPACE_PREVIEW:true,STRICT_LINK_PREVIEW:true,PREVIEW_LIBRARY:true
}));
vi.mock("./lib/pitch",()=>({createPitchBus:()=>({setPitch:vi.fn(),resume:async()=>{},dispose:vi.fn(),input:{}})}));
vi.mock("@vercel/speed-insights/react",()=>({SpeedInsights:()=>null}));
const id1="11111111-1111-1111-1111-111111111111";
const id2="22222222-2222-2222-2222-222222222222";
const id3="33333333-3333-3333-3333-333333333333";
const entry=(job_id:string,title:string,catalog=false):PreviewLibraryEntry=>({
  job_id,title,artist:"Synthetic",catalog,durationSeconds:40,revision:1,updated_at:"2026-01-01T00:00:00Z",sections:[],
});
const status=(jobId:string)=>({
  jobId,status:"succeeded",originalUrl:"https://oogttovmbltsdoysfqun.supabase.co/storage/v1/object/sign/aimw-workspace-preview/"+jobId+"/input.wav?token=synthetic",
  selected:[],stems:{},analysis:{durationSeconds:40,bpm:120,key:"C major",chords:[]},
});

function backend() {
  const songs = {"owner-a":[entry(id2,"Second fixture")],"owner-b":[entry(id3,"Other owner's fixture")]} as Record<string,PreviewLibraryEntry[]>;
  const calls = vi.fn(async(input:string,init?:RequestInit)=>{
    const owner=String((init?.headers as Record<string,string>)?.authorization).replace("Bearer ","");
    const rows=songs[owner];
    if(!rows) return Response.json({error:"denied"},{status:403});
    const url=new URL(input);
    const action=url.pathname.split("/").at(-1);
    if(action==="library-list") return Response.json(rows);
    if(action==="catalog-import") return Response.json({jobId:id1,status:"queued"});
    if(action==="split-status" || action==="status") {
      const jobId=url.searchParams.get("jobId")!;
      return Response.json(status(jobId));
    }
    const body=JSON.parse(String(init?.body));
    const existing=rows.find(item=>item.job_id===body.jobId);
    if(action==="library-ensure"){
      if(owner!=="owner-a"||body.jobId!==id1) return Response.json({error:"denied"},{status:403});
      if(existing) return Response.json(existing);
      const inserted={...entry(id1,"Vocal Sample 37",true),artist:"Fixture"};
      rows.push(inserted);return Response.json(inserted);
    }
    if(!existing) return Response.json({error:"not_found"},{status:404});
    if(existing.revision!==body.data.revision) return Response.json({error:"conflict"},{status:409});
    if(action==="library-patch"){
      Object.assign(existing,body.data,{revision:existing.revision+1,updated_at:"2026-01-02T00:00:00Z"});
      return Response.json(existing);
    }
    if(action==="library-remove"){
      rows.splice(rows.indexOf(existing),1); return Response.json({removed:true});
    }
    throw new Error("Unexpected route "+action);
  });
  vi.stubGlobal("fetch",calls);
  return {songs,calls};
}

beforeEach(()=>{
  auth.session={user:{id:"owner-a"},access_token:"owner-a"};
  auth.signOut.mockClear();
  window.history.replaceState({},"","/app");
  vi.spyOn(HTMLMediaElement.prototype,"pause").mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype,"load").mockImplementation(()=>{});
  vi.spyOn(HTMLMediaElement.prototype,"play").mockResolvedValue(undefined);
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();});
const library=()=>screen.getByRole("region",{name:"Private song library"});
const button=(name:string)=>within(library()).getByRole("button",{name});
const sectionEdit=()=>screen.getByRole("button",{name:"Edit",exact:true});

describe("private preview library and autosave",()=>{
  it("auto-saves import metadata, saves decimal sections, reopens two songs after remount and isolates another account",async()=>{
    const api=backend();
    const mediaSrc=vi.spyOn(HTMLMediaElement.prototype,"src","set");
    let view=render(<App/>);
    await screen.findByText("Second fixture");
    fireEvent.click(screen.getByRole("button",{name:"Use approved Audius sample"}));
    fireEvent.click(screen.getByRole("button",{name:"Verify and import original"}));
    await waitFor(()=>expect(api.songs["owner-a"]).toHaveLength(2));
    await waitFor(()=>expect(sectionEdit().hasAttribute("disabled")).toBe(false));
    fireEvent.click(sectionEdit());
    fireEvent.click(screen.getByRole("button",{name:"+ Add Section"}));
    fireEvent.change(screen.getByRole("textbox",{name:"Section 1 name"}),{target:{value:"Intro fixture"}});
    fireEvent.change(screen.getByRole("textbox",{name:"Section 1 start time"}),{target:{value:"00:01.125"}});
    expect(button("Second fixture Synthetic").hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button",{name:"Log out"}).hasAttribute("disabled")).toBe(true);
    await screen.findByText("Saved to library.");
    expect(api.songs["owner-a"].find(row=>row.job_id===id1)?.sections).toEqual([{label:"Intro fixture",start:1.125,end:10}]);
    fireEvent.click(screen.getByRole("button",{name:"Done"}));
    fireEvent.click(screen.getByRole("button",{name:/Intro fixture/}));
    const original=mediaSrc.mock.contexts[0] as HTMLAudioElement;
    expect(original.currentTime).toBe(1.125);
    fireEvent.click(button("Second fixture Synthetic"));
    await waitFor(()=>expect(screen.queryByRole("button",{name:/Intro fixture/})).toBeNull());
    await waitFor(()=>expect(sectionEdit().hasAttribute("disabled")).toBe(false));
    fireEvent.click(sectionEdit());
    fireEvent.click(screen.getByRole("button",{name:"+ Add Section"}));
    fireEvent.change(screen.getByRole("textbox",{name:"Section 1 name"}),{target:{value:"Second section"}});
    await screen.findByText("Saved to library.");
    fireEvent.click(screen.getByRole("button",{name:"Done"}));
    view.unmount();
    view=render(<App/>);
    await screen.findByText("Vocal Sample 37",{selector:"strong"});
    fireEvent.click(button("Vocal Sample 37 Fixture"));
    expect(await screen.findByRole("button",{name:/Intro fixture/})).toBeTruthy();
    fireEvent.click(button("Second fixture Synthetic"));
    expect(await screen.findByRole("button",{name:/Second section/})).toBeTruthy();
    fireEvent.click(sectionEdit());
    fireEvent.click(screen.getByRole("button",{name:"Delete section 1"}));
    await screen.findByText("Saved to library.");
    expect(api.songs["owner-a"].find(row=>row.job_id===id2)?.sections).toEqual([]);
    fireEvent.click(screen.getByRole("button",{name:"Done"}));
    // Every panel has its own persistent disclosure in the same header.
    fireEvent.change(screen.getByRole("textbox",{name:"Search library"}),{target:{value:"Vocal"}});
    expect(within(library()).queryByText("Second fixture")).toBeNull();
    const labels = ["Library","Chords / Scale","Import / Now Playing","Tempo","Time Signature","Key","Playback Controls","Lyrics","Stem Mixer","Transport","Song Structure"];
    expect(screen.queryByRole("button",{name:"Lyrics only"})).toBeNull();
    expect(screen.queryByRole("button",{name:"Lyrics + chords"})).toBeNull();
    for(const label of labels.filter(item=>item!=="Lyrics")){
      const toggle=screen.getByRole("button",{name:"Minimize "+label});
      const content=document.getElementById(toggle.getAttribute("aria-controls")!);
      expect(content?.hidden).toBe(false);
      fireEvent.click(toggle);
      expect(screen.getByRole("button",{name:"Maximize "+label}).getAttribute("aria-expanded")).toBe("false");
      expect(content?.hidden).toBe(true);
    }
    expect(screen.queryByRole("region",{name:"Private song library"})).toBeNull();
    expect(screen.getByRole("region",{name:"Lyrics panel"})).toBeTruthy();
    fireEvent.click(screen.getByRole("button",{name:"Minimize Lyrics"}));
    expect(screen.getByRole("button",{name:"Maximize Lyrics"}).getAttribute("aria-expanded")).toBe("false");
    for(const label of labels){
      fireEvent.click(screen.getByRole("button",{name:"Maximize "+label}));
      expect(screen.getByRole("button",{name:"Minimize "+label}).getAttribute("aria-expanded")).toBe("true");
    }
    expect(library()).toBeTruthy();
    auth.session={user:{id:"owner-b"},access_token:"owner-b"};
    view.rerender(<App/>);
    expect(screen.queryByText("Vocal Sample 37",{selector:"strong"})).toBeNull();
    expect(await screen.findByText("Other owner's fixture",{selector:"strong"})).toBeTruthy();
    expect(screen.queryByRole("button",{name:/Second section/})).toBeNull();
  },12000);

  it("preserves an unsaved draft on revision conflict; discard and reopen recovers",async()=>{
    const api=backend();
    render(<App/>);
    await screen.findByText("Second fixture");
    fireEvent.click(button("Second fixture Synthetic"));
    await waitFor(()=>expect(sectionEdit().hasAttribute("disabled")).toBe(false));
    fireEvent.click(sectionEdit());
    // Simulate another tab changing the server revision.
    api.songs["owner-a"][0].revision=2;
    fireEvent.click(screen.getByRole("button",{name:"+ Add Section"}));
    expect(await screen.findByText(/This song changed elsewhere/)).toBeTruthy();
    expect(screen.getByRole("textbox",{name:"Section 1 name"})).toBeTruthy();
    expect(screen.getByRole("button",{name:"Log out"}).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByText("Saved to library.")).toBeNull();
    fireEvent.click(screen.getByRole("button",{name:"Discard draft"}));
    fireEvent.click(within(library()).getByRole("button",{name:"Refresh"}));
    await waitFor(()=>expect(button("Second fixture Synthetic").hasAttribute("disabled")).toBe(false));
    fireEvent.click(button("Second fixture Synthetic"));
    await waitFor(()=>expect(sectionEdit().hasAttribute("disabled")).toBe(false));
    fireEvent.click(sectionEdit());
    fireEvent.click(screen.getByRole("button",{name:"+ Add Section"}));
    await screen.findByText("Saved to library.");
    expect(api.songs["owner-a"][0].revision).toBe(3);
  },8000);

  it("renames and removes saved metadata only",async()=>{
    const api=backend();
    vi.spyOn(window,"prompt").mockReturnValueOnce("Renamed fixture").mockReturnValueOnce("New artist");
    vi.spyOn(window,"confirm").mockReturnValue(true);
    render(<App/>);
    await screen.findByText("Second fixture");
    fireEvent.click(within(library()).getByRole("button",{name:"Edit Second fixture"}));
    await screen.findByText("Renamed fixture");
    expect(api.songs["owner-a"][0].artist).toBe("New artist");
    fireEvent.click(within(library()).getByRole("button",{name:"Remove Renamed fixture"}));
    await screen.findByText("Your private library is empty.");
    expect(api.songs["owner-a"]).toEqual([]);
    expect(api.calls.mock.calls.every(([url])=>!url.includes("/storage/"))).toBe(true);
  });
});
