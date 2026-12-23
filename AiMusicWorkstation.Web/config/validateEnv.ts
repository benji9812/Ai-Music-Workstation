// Only browser-safe Supabase credentials may enter a Vite bundle.
const offlineKeys = new Set(["synthetic-ci-placeholder", "synthetic-browser-fixture"]);

export function validateClientEnv(env: Record<string, string>, offline = false) {
  const key = env.VITE_SUPABASE_ANON_KEY;
  if (!key && !env.VITE_SUPABASE_URL) return; // Unconfigured build shows the setup error.
  if (offline && offlineKeys.has(key)) return;
  if (key && /^sb_publishable_[a-zA-Z0-9_-]+$/.test(key)) return;

  if (key && /^[a-zA-Z0-9_-]+[.][a-zA-Z0-9_-]+[.][a-zA-Z0-9_-]+$/.test(key)) {
    try {
      const [, payload] = key.split(".");
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      const target = new URL(env.VITE_SUPABASE_URL).hostname.match(/^([a-z0-9]+)[.]supabase[.]co$/);
      if (claims.role === "anon" && (!target || claims.ref === target[1])) return;
    } catch {
      // Report below without the input, even if the value cannot be decoded.
    }
  }
  throw new Error("VITE_SUPABASE_ANON_KEY must be a public key for the configured project (publishable or legacy anon).");
}
