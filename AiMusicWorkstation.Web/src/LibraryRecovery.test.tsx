// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Session } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LibraryRecovery from "./LibraryRecovery";

const auth = vi.hoisted(() => ({
  change: (_event: string, _session: Session | null) => {},
  from: vi.fn(),
  signIn: vi.fn(),
}));

vi.mock("./lib/supabaseClient", () => ({
  supabase: {
    from: auth.from,
    auth: {
      onAuthStateChange: (listener: typeof auth.change) => {
        auth.change = listener;
        listener("INITIAL_SESSION", null);
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      signInWithPassword: auth.signIn,
      signOut: async () => { auth.change("SIGNED_OUT", null); return {}; },
    },
  },
}));

const session = (id: string) => ({ user: { id } }) as Session;
const result = (data: unknown, error: unknown = null) => ({ data, error });
function api(handler: (table: string, owner: string) => unknown | Promise<unknown>) {
  auth.from.mockImplementation(table => {
    let owner = "";
    const chain = {
      select: (columns: string) => {
        expect(columns).not.toMatch(/path|url|lyrics|\*/);
        return chain;
      },
      eq: (field: string, value: string) => {
        expect(field).toBe("user_id");
        owner = value;
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      abortSignal: () => Promise.resolve(handler(table, owner)),
    };
    return chain;
  });
}
beforeEach(() => {
  vi.stubEnv("VITE_SUPABASE_URL", "https://rsynmievakeeccdbczqy.supabase.co");
  vi.stubEnv("VITE_WORKSPACE_PREVIEW_API", "");
  auth.from.mockReset();
  auth.signIn.mockReset();
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe("read-only library entry", () => {
  it("reads only after sign-in and clears the previous owner's records", async () => {
    api((table, owner) => result(table === "songs" && owner === "A" ?
      [{ id: "p1", title: "Synthetic song", artist: "Example", bpm: 123, key: "C major" }] : []));
    auth.signIn.mockImplementation(async () => { auth.change("SIGNED_IN", session("A")); return {}; });
    render(<LibraryRecovery />);
    expect(auth.from).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "test@example.com" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "mock-password" } });
    fireEvent.click(screen.getByRole("button", { name: /sign in to your existing account/i }));
    expect(await screen.findByText("Synthetic song")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    act(() => auth.change("SIGNED_IN", session("B")));
    expect(screen.queryByText("Synthetic song")).toBeNull();
    expect(await screen.findByText("No saved songs for this account.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
    expect(await screen.findByRole("button", { name: /sign in to your existing account/i })).toBeTruthy();
  });

  it("keeps a failed read distinct from an empty library and allows retry", async () => {
    let failing = true;
    api(table => result([], failing && table === "songs" ? { status: 500 } : null));
    render(<LibraryRecovery />);
    act(() => auth.change("SIGNED_IN", session("A")));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not read the library");
    expect(screen.queryByText("No saved songs for this account.")).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole("button", { name: /reload library/i }));
    expect(await screen.findByText("No saved songs for this account.")).toBeTruthy();
  });

  it("does not use a wrong project or mix write-capable Preview with the recovery build", () => {
    vi.stubEnv("VITE_WORKSPACE_PREVIEW_API", "https://example.com");
    render(<LibraryRecovery />);
    expect(screen.getByRole("alert").textContent).toContain("configuration");
    expect(auth.from).not.toHaveBeenCalled();
  });
});
