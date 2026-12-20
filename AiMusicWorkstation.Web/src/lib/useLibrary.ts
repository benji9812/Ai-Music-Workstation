import { useCallback, useEffect, useRef, useState } from "react";
import type { SongProject } from "../projectLoading";

type Group = { id: string; name: string };
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const empty = {
  projects: [] as SongProject[],
  groups: [] as Group[],
  projectsLoaded: false,
  projectError: false,
  groupError: false,
  pending: true,
};

async function readList<T>(request: Promise<Response>, wrapper?: string): Promise<T[]> {
  const response = await request;
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  const records = !Array.isArray(data) && wrapper ? data?.[wrapper] : data;
  if (!Array.isArray(records)) throw new Error("Invalid library response");
  return records;
}

export function useLibrary(accountId: string | undefined, fetch: Fetch, base: string) {
  const request = useRef<AbortController | null>(null);
  const [snapshot, setSnapshot] = useState<{ owner: string; data: typeof empty }>();
  const fetchLibrary = useCallback(async () => {
    if (!accountId) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSnapshot(old => ({
      owner: accountId,
      data: { ...(old?.owner === accountId ? old.data : empty), pending: true },
    }));
    const options = { signal: controller.signal };
    const [projects, groups] = await Promise.allSettled([
      readList<SongProject>(fetch(`${base}/api/library/projects`, options), "projects"),
      readList<Group>(fetch(`${base}/api/groups`, options)),
    ]);
    if (controller.signal.aborted) return;
    setSnapshot(old => {
      const current = old?.owner === accountId ? old.data : empty;
      return {
        owner: accountId,
        data: {
          projects: projects.status === "fulfilled" ? projects.value : current.projects,
          groups: groups.status === "fulfilled" ? groups.value : current.groups,
          projectsLoaded: projects.status === "fulfilled" || current.projectsLoaded,
          projectError: projects.status === "rejected",
          groupError: groups.status === "rejected",
          pending: false,
        },
      };
    });
  }, [accountId, fetch, base]);

  useEffect(() => {
    if (accountId) void fetchLibrary();
    else setSnapshot(undefined);
    return () => request.current?.abort();
  }, [fetchLibrary, accountId]);

  return { ...(snapshot?.owner === accountId && snapshot ? snapshot.data : empty), fetchLibrary };
}
