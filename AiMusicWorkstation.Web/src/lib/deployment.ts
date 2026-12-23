export const ISOLATED_ORIGIN = "https://oogttovmbltsdoysfqun.supabase.co";
export const ENDPOINT = ISOLATED_ORIGIN + "/functions/v1/workspace-preview";
export const LIBRARY_ORIGIN = "https://rsynmievakeeccdbczqy.supabase.co";

type Settings = {
  project?: string;
  previewApi?: string;
  catalog?: string;
  recovery?: string;
  gateway?: string;
  development: boolean;
};

function validOrigin(value: string, local: boolean) {
  try {
    const url = new URL(value);
    if (url.origin !== value || url.hostname.endsWith(".") ||
        url.hostname.endsWith(".azurewebsites.net")) return false;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (loopback) return local && ["http:", "https:"].includes(url.protocol);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

// Resolve the target before loading any module that can restore a session.
export function resolveDeployment(settings: Settings) {
  const { project, previewApi, catalog, recovery, development } = settings;
  const gateway = settings.gateway?.replace(/\/$/, "");
  if (!project || !validOrigin(project, development)) return null;
  if ([catalog, recovery].some(flag => flag && flag !== "false" && flag !== "true")) return null;
  if (previewApi || catalog === "true") {
    if (project !== ISOLATED_ORIGIN || previewApi !== ENDPOINT || recovery === "true" || gateway) {
      return null;
    }
    return { mode: "preview", gateway: "" } as const;
  }
  if (recovery === "true") {
    if (project !== LIBRARY_ORIGIN || gateway) return null;
    return { mode: "recovery", gateway: "" } as const;
  }
  if (development && project === LIBRARY_ORIGIN) return null;
  const api = gateway || (development ? "http://localhost:5082" : "");
  if (!validOrigin(api, development)) return null;
  return { mode: "gateway", gateway: api } as const;
}

export const deployment = resolveDeployment({
  project: import.meta.env.VITE_SUPABASE_URL,
  previewApi: import.meta.env.VITE_WORKSPACE_PREVIEW_API,
  catalog: import.meta.env.VITE_WORKSPACE_CATALOG,
  recovery: import.meta.env.VITE_LIBRARY_RECOVERY,
  gateway: import.meta.env.VITE_API_URL,
  development: import.meta.env.DEV,
});
