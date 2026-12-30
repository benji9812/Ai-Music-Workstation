-- Additive, isolated Preview only (oogttovmbltsdoysfqun). No media deletion,
-- new jobs, queue limits, storage grants or production changes.
BEGIN;
CREATE TABLE aimw_preview.library_entries (
  job_id uuid PRIMARY KEY REFERENCES aimw_preview.jobs(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 255),
  artist text NOT NULL CHECK (char_length(btrim(artist)) BETWEEN 1 AND 255),
  sections jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sections)='array'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE aimw_preview.library_entries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON aimw_preview.library_entries FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.aimw_wp_library(p_owner uuid,p_action text,p_id uuid,p_data jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j aimw_preview.jobs; entry aimw_preview.library_entries;
  title_value text; artist_value text; sections_value jsonb; section jsonb;
  start_value numeric; end_value numeric; previous_end numeric:=0; duration numeric;
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 IF p_action='list' THEN
   RETURN coalesce((
     SELECT jsonb_agg(to_jsonb(e)||jsonb_build_object('catalog',job.source_key IS NOT NULL,'durationSeconds',job.analysis->'durationSeconds') ORDER BY e.updated_at DESC,e.job_id)
     FROM aimw_preview.library_entries e JOIN aimw_preview.jobs job ON job.id=e.job_id
     WHERE job.owner_id=p_owner AND job.parent_id IS NULL AND job.status='succeeded'
   ),'[]'::jsonb);
 END IF;
 IF p_action IS NULL OR p_action NOT IN ('ensure','patch','remove') OR p_id IS NULL OR
   p_data IS NULL OR jsonb_typeof(p_data)<>'object' THEN RETURN '{"error":"bad_input"}'; END IF;
 SELECT * INTO j FROM aimw_preview.jobs
 WHERE id=p_id AND owner_id=p_owner AND parent_id IS NULL AND status='succeeded' FOR UPDATE;
 IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
 SELECT * INTO entry FROM aimw_preview.library_entries WHERE job_id=p_id FOR UPDATE;
 IF p_action='ensure' THEN
   IF NOT FOUND THEN
     IF j.source_key IS NULL AND (jsonb_typeof(p_data->'title') IS DISTINCT FROM 'string' OR jsonb_typeof(p_data->'artist') IS DISTINCT FROM 'string') THEN RETURN '{"error":"bad_input"}'; END IF;
     title_value:=CASE WHEN j.source_key IS NOT NULL THEN 'Vocal Sample 37' ELSE btrim(p_data->>'title') END;
     artist_value:=CASE WHEN j.source_key IS NOT NULL THEN 'Enlia' ELSE btrim(p_data->>'artist') END;
     IF title_value IS NULL OR char_length(title_value) NOT BETWEEN 1 AND 255
       OR artist_value IS NULL OR char_length(artist_value) NOT BETWEEN 1 AND 255
     THEN RETURN '{"error":"bad_input"}'; END IF;
     INSERT INTO aimw_preview.library_entries(job_id,title,artist) VALUES(p_id,title_value,artist_value) RETURNING * INTO entry;
   END IF;
 ELSIF p_action='remove' THEN
   IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
   IF jsonb_typeof(p_data->'revision') IS DISTINCT FROM 'number' OR p_data->>'revision' <> entry.revision::text
   THEN RETURN '{"error":"conflict"}'; END IF;
   DELETE FROM aimw_preview.library_entries WHERE job_id=p_id;
   RETURN '{"removed":true}';
 ELSE
   IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
   IF jsonb_typeof(p_data->'revision') IS DISTINCT FROM 'number' OR p_data->>'revision' <> entry.revision::text
   THEN RETURN '{"error":"conflict"}'; END IF;
   IF EXISTS(SELECT 1 FROM jsonb_object_keys(p_data) k WHERE k NOT IN ('revision','title','artist','sections'))
   THEN RETURN '{"error":"bad_input"}'; END IF;
   IF (p_data ? 'title' AND jsonb_typeof(p_data->'title') IS DISTINCT FROM 'string') OR (p_data ? 'artist' AND jsonb_typeof(p_data->'artist') IS DISTINCT FROM 'string') THEN RETURN '{"error":"bad_input"}'; END IF;
   title_value:=CASE WHEN p_data ? 'title' THEN btrim(p_data->>'title') ELSE entry.title END;
   artist_value:=CASE WHEN p_data ? 'artist' THEN btrim(p_data->>'artist') ELSE entry.artist END;
   sections_value:=CASE WHEN p_data ? 'sections' THEN p_data->'sections' ELSE entry.sections END;
   IF title_value IS NULL OR char_length(title_value) NOT BETWEEN 1 AND 255
     OR artist_value IS NULL OR char_length(artist_value) NOT BETWEEN 1 AND 255
     OR sections_value IS NULL OR jsonb_typeof(sections_value)<>'array'
   THEN RETURN '{"error":"bad_input"}'; END IF;
   IF jsonb_array_length(sections_value)>128 OR octet_length(sections_value::text)>16384
   THEN RETURN '{"error":"bad_input"}'; END IF;
   IF jsonb_typeof(j.analysis->'durationSeconds') IS DISTINCT FROM 'number' THEN RETURN '{"error":"bad_input"}'; END IF;
   duration:=(j.analysis->>'durationSeconds')::numeric;
   FOR section IN SELECT value FROM jsonb_array_elements(sections_value) LOOP
     IF jsonb_typeof(section) IS DISTINCT FROM 'object' OR jsonb_typeof(section->'label') IS DISTINCT FROM 'string'
       OR jsonb_typeof(section->'start') IS DISTINCT FROM 'number' OR jsonb_typeof(section->'end') IS DISTINCT FROM 'number'
       OR char_length(btrim(section->>'label')) NOT BETWEEN 1 AND 100
     THEN RETURN '{"error":"bad_input"}'; END IF;
     IF EXISTS(SELECT 1 FROM jsonb_object_keys(section) k WHERE k NOT IN ('label','start','end'))
     THEN RETURN '{"error":"bad_input"}'; END IF;
     start_value:=(section->>'start')::numeric;
     end_value:=(section->>'end')::numeric;
     IF start_value<previous_end OR end_value<=start_value OR end_value>duration+0.001
     THEN RETURN '{"error":"bad_input"}'; END IF;
     previous_end:=end_value;
   END LOOP;
   UPDATE aimw_preview.library_entries SET title=title_value,artist=artist_value,sections=sections_value,
     revision=revision+1,updated_at=clock_timestamp() WHERE job_id=p_id RETURNING * INTO entry;
 END IF;
 RETURN to_jsonb(entry)||jsonb_build_object('catalog',j.source_key IS NOT NULL,'durationSeconds',j.analysis->'durationSeconds');
END $$;
REVOKE ALL ON FUNCTION public.aimw_wp_library(uuid,text,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.aimw_wp_library(uuid,text,uuid,jsonb) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
