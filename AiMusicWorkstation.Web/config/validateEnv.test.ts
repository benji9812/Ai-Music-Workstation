import { describe, expect, it } from "vitest";
import { validateClientEnv } from "./validateEnv";

const project = "oogttovmbltsdoysfqun";
const settings = (key: string) => ({
  VITE_SUPABASE_URL: "https://" + project + ".supabase.co",
  VITE_SUPABASE_ANON_KEY: key,
});
const jwt = (role: string, ref = project) => ["fixture", Buffer.from(JSON.stringify({ role, ref })).toString("base64url"), "signature"].join(".");

describe("public browser credentials", () => {
  it.each(["sb_publishable_fixture", jwt("anon")])("accepts a public API-key format", key => {
    expect(() => validateClientEnv(settings(key))).not.toThrow();
  });

  it.each(["sb_secret_inert-test", jwt("service_role"), jwt("authenticated"), jwt("anon", "wrong-project"), "invalid", ""])(
    "blocks a private, mismatched or invalid key without logging the value", key => {
      expect(() => validateClientEnv(settings(key), true)).toThrow("must be a public key");
    },
  );

  it("allows only the fixed offline fixtures in explicit test mode", () => {
    expect(() => validateClientEnv(settings("synthetic-browser-fixture"))).toThrow();
    expect(() => validateClientEnv(settings("synthetic-browser-fixture"), true)).not.toThrow();
    expect(() => validateClientEnv(settings("synthetic-ci-placeholder"), true)).not.toThrow();
  });
});
