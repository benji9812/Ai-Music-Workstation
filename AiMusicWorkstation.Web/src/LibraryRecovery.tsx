import { useEffect, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "./lib/supabaseClient";
import { LIBRARY_ORIGIN as PROJECT } from "./lib/deployment";

type Song = { id: string; title: string | null; artist: string | null; bpm: number | null; key: string | null; group_id: string | null };
type Group = { id: string; name: string };
type Snapshot = { owner: string; songs: Song[]; groups: Group[]; groupsFailed: boolean; issue: boolean };

async function readExistingLibrary(owner: string, signal: AbortSignal) {
  const [songs, groups] = await Promise.all([
    supabase.from("songs").select("id,title,artist,bpm,key,group_id")
      .eq("user_id", owner).order("title").order("id").limit(100).abortSignal(signal),
    supabase.from("song_groups").select("id,name")
      .eq("user_id", owner).order("name").order("id").limit(100).abortSignal(signal),
  ]);
  if (songs.error || !Array.isArray(songs.data)) throw new Error("Library unavailable");
  return { songs: songs.data as Song[], groups: (groups.data ?? []) as Group[], groupsFailed: !!groups.error };
}

function Library({ owner }: { owner: string }) {
  const [version, refresh] = useState(0);
  const [entry, setEntry] = useState<Snapshot>();
  useEffect(() => {
    const controller = new AbortController();
    void readExistingLibrary(owner, controller.signal).then(result => {
      if (!controller.signal.aborted) setEntry({ owner, ...result, issue: false });
    }).catch(() => {
      if (!controller.signal.aborted) setEntry({ owner, songs: [], groups: [], groupsFailed: false, issue: true });
    });
    return () => controller.abort();
  }, [owner, version]);
  const active = entry?.owner === owner ? entry : undefined;
  return (
    <section aria-label="Existing projects">
      {!active ? <p role="status">Reading your library…</p> :
        active.issue ? <p role="alert">Could not read the library.</p> :
        active.songs.length === 0 ? <p>No saved songs for this account.</p> : (
          <ul>{active.songs.map(song => (
            <li key={song.id}>
              <strong>{song.title || "Untitled track"}</strong>
              {song.artist && <> · {song.artist}</>}
              {typeof song.bpm === "number" && song.bpm > 0 && <> · {song.bpm} BPM</>}
              {song.key && <> · {song.key}</>}
              {song.group_id && active.groups.find(g => g.id === song.group_id) && <> · {active.groups.find(g => g.id === song.group_id)?.name}</>}
            </li>
          ))}</ul>
        )}
      {active?.groupsFailed && <p role="status">Song groups could not be loaded.</p>}
      <button type="button" className="btn-primary" onClick={() => { setEntry(undefined); refresh(i => i + 1); }}>Reload library</button>
    </section>
  );
}

function RecoverySignIn() {
  const [session, setSession] = useState<Session | null>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => setSession(session));
    return () => subscription.unsubscribe();
  }, []);

  const onSignIn = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setPending(true);
    setError("");
    try {
      const result = await supabase.auth.signInWithPassword({
        email: String(form.get("email") || "").trim(),
        password: String(form.get("password") || ""),
      });
      if (result.error) setError("Sign-in failed. Check your existing account details.");
    } catch { setError("Sign-in is unavailable. Try again."); }
    finally { setPending(false); }
  };
  return (
    <main className="glass-panel" style={{ maxWidth: 620, margin: "40px auto", padding: 28 }}>
      <h1 className="section-title">AI Music Workstation · Library check</h1>
      <p>Read-only access to the existing library. No uploads, audio playback or edits in this check.</p>
      {session === undefined ? <p role="status">Checking session…</p> : session ? (
        <>
          <Library owner={session.user.id} key={session.user.id} />
          <button type="button" disabled={pending} onClick={async () => {
            setPending(true);
            setError("");
            try {
              const result = await supabase.auth.signOut({ scope: "local" });
              if (result.error) setError("Could not sign out. Try again.");
            } catch { setError("Could not sign out. Try again."); }
            finally { setPending(false); }
          }}>Sign out</button>
        </>
      ) : (
        <form className="flex flex-col gap-2" onSubmit={onSignIn}>
          <label htmlFor="recovery-email">Email</label>
          <input id="recovery-email" className="input-dark" type="email" name="email" autoComplete="username" required />
          <label htmlFor="recovery-password">Password</label>
          <input id="recovery-password" className="input-dark" type="password" name="password" autoComplete="current-password" required />
          <button type="submit" className="btn-primary" disabled={pending}>Sign in to your existing account</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}

export default function LibraryRecovery() {
  if (import.meta.env.VITE_SUPABASE_URL !== PROJECT || import.meta.env.VITE_WORKSPACE_PREVIEW_API) {
    return <p role="alert">Library check disabled: project configuration does not match.</p>;
  }
  return <RecoverySignIn />;
}
