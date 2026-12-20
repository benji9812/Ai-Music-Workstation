// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLibrary } from "./useLibrary";

afterEach(cleanup);
const base = "http://localhost:5000";
const response = (data: unknown) => new Response(JSON.stringify(data));
const project = { id: "p1", title: "Test", groupId: "g1" };

describe("useLibrary", () => {
  it("only identifies an empty library after a successful projects response", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([]));
    const { result } = renderHook(() => useLibrary("one", fetch, base));
    expect(result.current.pending).toBe(true);
    await waitFor(() => expect(result.current.pending).toBe(false));
    expect(result.current.projectsLoaded).toBe(true);
    expect(result.current.projects).toEqual([]);
  });

  it("keeps projects if groups fail and keeps the last good data on refresh failure", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ projects: [project] }))
      .mockRejectedValueOnce(new TypeError("offline"));
    const { result } = renderHook(() => useLibrary("one", fetch, base));
    await waitFor(() => expect(result.current.groupError).toBe(true));
    expect(result.current.projects).toEqual([project]);
    expect(result.current.projectError).toBe(false);

    fetch.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(response([]));
    await act(async () => { await result.current.fetchLibrary(); });
    expect(result.current.projectError).toBe(true);
    expect(result.current.projects).toEqual([project]);
  });

  it("does not show stale results after switching accounts", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response([project]))
      .mockResolvedValueOnce(response([]))
      .mockImplementation(() => new Promise(() => {}));
    const { rerender, result } = renderHook(({ owner }) => useLibrary(owner, fetch, base), { initialProps: { owner: "one" } });
    await waitFor(() => expect(result.current.projects).toHaveLength(1));
    rerender({ owner: "two" });
    expect(result.current.projects).toEqual([]);
    expect(result.current.projectsLoaded).toBe(false);
  });

  it("does not interpret HTTP errors as a confirmed empty library", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response("<html>", { status: 403 })).mockResolvedValueOnce(response([]));
    const { result } = renderHook(() => useLibrary("one", fetch, base));
    await waitFor(() => expect(result.current.projectError).toBe(true));
    expect(result.current.projectsLoaded).toBe(false);
  });
});
