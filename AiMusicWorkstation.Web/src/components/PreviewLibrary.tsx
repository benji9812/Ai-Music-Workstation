import {useState} from "react";
import type {PreviewLibraryEntry} from "../lib/workspacePreview";

type Props = {
  entries: PreviewLibraryEntry[]; currentId?: string; loading: boolean; error: string | null;
  busy: boolean; canSave: boolean; refresh: () => void; save: () => void;
  open: (entry: PreviewLibraryEntry) => void; edit: (entry: PreviewLibraryEntry) => void;
  remove: (entry: PreviewLibraryEntry) => void;
};
export function PreviewLibrary({entries, currentId, loading, error, busy, canSave, refresh, save, open, edit, remove}: Props) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("recent");
  const normalized = query.trim().toLocaleLowerCase();
  const matches = entries.filter(entry => (entry.title + " " + entry.artist).toLocaleLowerCase().includes(normalized));
  if(sort === "title") matches.sort((a,b) => a.title.localeCompare(b.title) || a.artist.localeCompare(b.artist));
  else if(sort === "artist") matches.sort((a,b) => a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title));
  else matches.sort((a,b) => b.updated_at.localeCompare(a.updated_at));
  return <section aria-label="Private song library">
    <h2 className="section-title">Library</h2>
    <input className="input-dark" aria-label="Search library" placeholder="Search title or artist" value={query} onChange={event => setQuery(event.target.value)} />
    <select className="input-dark" aria-label="Sort library" value={sort} onChange={event => setSort(event.target.value)}>
      <option value="recent">Recently changed</option><option value="title">Title</option><option value="artist">Artist</option>
    </select>
    <div className="flex gap-1">
      <button className="btn-icon" disabled={busy || loading} onClick={refresh}>Refresh</button>
      {canSave && <button className="btn-primary" disabled={busy} onClick={save}>Save current song</button>}
    </div>
    {loading && <p role="status">Loading private library…</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && !error && matches.length === 0 && <p>{entries.length ? "No matching songs." : "Your private library is empty."}</p>}
    {matches.map(entry => <div key={entry.job_id} className="glass-panel-inner mb-1">
      <button className="btn-icon library-song" aria-label={entry.title + " " + entry.artist} disabled={busy} aria-current={currentId === entry.job_id ? "true" : undefined} onClick={() => open(entry)}>
        <strong>{entry.title}</strong><span>{entry.artist}</span>
      </button>
      <button className="btn-icon" aria-label={`Edit ${entry.title}`} disabled={busy} onClick={() => edit(entry)}>Edit</button>
      <button className="btn-icon" aria-label={`Remove ${entry.title}`} disabled={busy} onClick={() => remove(entry)}>Remove</button>
    </div>)}
  </section>;
}
