// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";

const auth = vi.hoisted(() => {
  // This suite exercises gateway uploads even when the shell builds the isolated catalog.
  vi.stubEnv("VITE_WORKSPACE_PREVIEW_API", "");
  vi.stubEnv("VITE_WORKSPACE_CATALOG", "false");
  vi.stubEnv("VITE_LIBRARY_RECOVERY", "false");
  vi.stubEnv("VITE_SUPABASE_URL", "https://oogttovmbltsdoysfqun.supabase.co");
  vi.stubEnv("VITE_API_URL", "http://127.0.0.1:5082");
  vi.stubGlobal("AudioContext", class {});

  const session = { user: { id: "local-test-user" }, access_token: "mock-test-token" };
  return {
    session, initialized: true,
    initialize: async () => () => {},
    signOut: async () => {},
  };
});
vi.mock("./store/authStore", () => ({ useAuthStore: () => auth }));
vi.mock("./lib/supabaseClient", () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: auth.session } }) } },
}));
vi.mock("@vercel/speed-insights/react", () => ({ SpeedInsights: () => null }));

afterAll(() => { vi.unstubAllEnvs(); });

beforeEach(() => {
  window.history.replaceState({}, "", "/app");
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("library feedback in the app", () => {
  it("renders a retry on service failure, then a confirmed empty library", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("stopped", { status: 403 }))
      .mockResolvedValueOnce(new Response("[]"))
      .mockResolvedValueOnce(new Response("[]"))
      .mockResolvedValueOnce(new Response("[]"));
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    expect(await screen.findByText("Could not load projects.")).toBeTruthy();
    expect(screen.queryByText("Library is empty")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Library is empty")).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("shows a grouped project even when the groups request fails", async () => {
    const project = { id: "p1", title: "Test Project", artist: "Synthetic", groupId: "missing", sections: [] };
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify([project]))).mockRejectedValueOnce(new TypeError("offline"));
    vi.stubGlobal("fetch", fetch);
    render(<App />);
    await waitFor(() => expect(screen.getByText("Test Project")).toBeTruthy());
    expect(screen.getByText("Could not load groups.")).toBeTruthy();
  });
});


describe("local file quick analysis", () => {
  it("loads the original before analysis returns and never starts extra inference by itself", async () => {
    const fetch = vi.fn().mockImplementation(async () => new Response("[]"));
    vi.stubGlobal("fetch", fetch);
    const mediaSource = vi.spyOn(HTMLMediaElement.prototype, "src", "set");
    const mockBlobUrl = "blob:local-synthetic";
    const originalUrl = URL;
    vi.stubGlobal("URL", class extends originalUrl {
      static createObjectURL() { return mockBlobUrl; }
      static revokeObjectURL() {}
    });

    class Upload {
      static last: Upload;
      constructor() { Upload.last = this; }
      upload = {};
      open = vi.fn();
      setRequestHeader = vi.fn();
      send = vi.fn();
      abort = vi.fn();
      status = 200;
      responseText = JSON.stringify({ status: "success", bpm: 120, key: "C major", original_path: "test.wav" });
      onload?: () => void;
      onloadend?: () => void;
    }
    vi.stubGlobal("XMLHttpRequest", Upload);
    const { container } = render(<App />);
    await screen.findByText("Library is empty");
    fireEvent.click(screen.getByRole("checkbox", { name: "Chords" }));
    const file = new File(["synthetic bytes"], "Fixture.wav", { type: "audio/wav" });
    fireEvent.change(container.querySelector("input[type=file]")!, { target: { files: [file] } });
    expect(mediaSource).toHaveBeenCalledWith(mockBlobUrl);
    await waitFor(() => expect(Upload.last?.send).toHaveBeenCalledTimes(1));
    const sent = Upload.last.send.mock.calls[0][0] as FormData;
    expect([sent.get("tempo"), sent.get("tonality"), sent.get("harmony")]).toEqual(["true", "true", "false"]);
    expect(Upload.last.open).toHaveBeenCalledWith("POST", "http://127.0.0.1:5082/api/import/analyze-quick", true);

    act(() => { Upload.last.onload?.(); Upload.last.onloadend?.(); });
    expect(screen.getByText("Quick analysis complete. Not saved to your library.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Transcribe lyrics" })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(2); // projects and groups only
    fetch.mockResolvedValueOnce(Response.json({status:"error"}));
    fireEvent.click(screen.getByRole("button", { name: "Transcribe lyrics" }));
    expect(await screen.findByText(/Lyrics unavailable/)).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "Transcribe lyrics" }).hasAttribute("disabled")).toBe(false);
  });
});
