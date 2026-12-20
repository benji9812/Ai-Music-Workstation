-- Disposable Preview only: Supabase project oogttovmbltsdoysfqun.
-- NOT a production migration. Run once in the designated isolated project only.
BEGIN;
CREATE SCHEMA aimw_preview;
REVOKE ALL ON SCHEMA aimw_preview FROM PUBLIC, anon, authenticated;
CREATE TABLE aimw_preview.allowed_accounts (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE
);

CREATE TABLE aimw_preview.jobs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  owner_id uuid NOT NULL,
  original_suffix text NOT NULL CHECK (original_suffix IN ('.mp3','.wav','.m4a','.mp4','.flac','.ogg','.webm')),
  expected_bytes integer NOT NULL CHECK (expected_bytes BETWEEN 1 AND 20971520),
  status text NOT NULL DEFAULT 'uploading'
    CHECK (status IN ('uploading','queued','running','succeeded','failed')),
  mode text CHECK (mode IN ('quick','stems')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  uploaded_at timestamptz,
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  lease_id uuid,
  lease_until timestamptz,
  completed_lease_id uuid,
  analysis jsonb,
  CHECK ((status = 'running' AND lease_id IS NOT NULL AND lease_until IS NOT NULL) OR
         (status <> 'running' AND lease_id IS NULL AND lease_until IS NULL)),
  CHECK ((status = 'succeeded' AND completed_lease_id IS NOT NULL AND analysis IS NOT NULL) OR
         (status <> 'succeeded' AND completed_lease_id IS NULL AND analysis IS NULL))
);
ALTER TABLE aimw_preview.allowed_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE aimw_preview.jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA aimw_preview FROM PUBLIC, anon, authenticated;
CREATE INDEX aimw_preview_poll ON aimw_preview.jobs (created_at, id) WHERE status IN ('queued','running');

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('aimw-workspace-preview','aimw-workspace-preview',false,20971520,
 ARRAY['audio/mpeg','audio/mp3','audio/wav','audio/x-wav','audio/wave','audio/vnd.wave',
 'audio/mp4','audio/m4a','audio/x-m4a','audio/flac','audio/x-flac','audio/ogg','audio/webm']);
-- Even if the Preview project later gets a permissive policy elsewhere, these
-- restrictive policies keep direct anonymous/authenticated CRUD off this bucket.
CREATE POLICY aimw_workspace_preview_denies_direct_objects ON storage.objects AS RESTRICTIVE
 FOR ALL TO anon, authenticated
 USING (bucket_id <> 'aimw-workspace-preview')
 WITH CHECK (bucket_id <> 'aimw-workspace-preview');
CREATE POLICY aimw_workspace_preview_denies_direct_bucket ON storage.buckets AS RESTRICTIVE
 FOR ALL TO anon, authenticated
 USING (id <> 'aimw-workspace-preview')
 WITH CHECK (id <> 'aimw-workspace-preview');

CREATE FUNCTION public.aimw_wp_allowed(p_owner uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
 SELECT EXISTS (SELECT 1 FROM aimw_preview.allowed_accounts WHERE user_id = p_owner);
$$;

CREATE FUNCTION public.aimw_wp_prepare(p_owner uuid, p_suffix text, p_size integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE new_job aimw_preview.jobs;
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 IF p_suffix IS NULL OR p_suffix NOT IN ('.mp3','.wav','.m4a','.mp4','.flac','.ogg','.webm')
   OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 20971520 THEN RETURN '{"error":"bad_input"}'; END IF;
 -- Serialize reservation counting, even when two users prepare simultaneously.
 PERFORM pg_advisory_xact_lock(83660181873712);
 -- Four lifetime reservations per prototype until the operator explicitly
 -- cleans objects after signed URLs expire. Count failed/abandoned jobs too.
 IF (SELECT count(*) FROM aimw_preview.jobs) >= 4
   OR (SELECT count(*) FROM aimw_preview.jobs WHERE owner_id=p_owner
       AND status IN ('uploading','queued','running')) >= 2
   THEN RETURN '{"error":"capacity"}'; END IF;
 INSERT INTO aimw_preview.jobs (owner_id, original_suffix, expected_bytes)
 VALUES (p_owner,p_suffix,p_size) RETURNING * INTO new_job;
 RETURN to_jsonb(new_job);
END;
$$;

CREATE FUNCTION public.aimw_wp_submit(p_owner uuid, p_id uuid, p_mode text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE j aimw_preview.jobs;
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 IF p_mode IS NULL OR p_mode NOT IN ('quick','stems') THEN RETURN '{"error":"bad_input"}'; END IF;
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id AND owner_id=p_owner FOR UPDATE;
 IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
 IF j.status <> 'uploading' THEN
   IF j.mode = p_mode THEN RETURN to_jsonb(j); END IF;
   RETURN '{"error":"conflict"}';
 END IF;
 IF j.created_at < clock_timestamp() - interval '30 minutes'
   THEN RETURN '{"error":"conflict"}'; END IF;
 IF NOT EXISTS (
   SELECT 1 FROM storage.objects
   WHERE bucket_id='aimw-workspace-preview'
    AND name=j.id::text || '/input' || j.original_suffix
    AND metadata->>'size'=j.expected_bytes::text
    AND metadata->>'mimetype' IN
      ('audio/mpeg','audio/mp3','audio/wav','audio/x-wav','audio/wave','audio/vnd.wave',
       'audio/mp4','audio/m4a','audio/x-m4a','audio/flac','audio/x-flac','audio/ogg','audio/webm')
 ) THEN RETURN '{"error":"missing_upload"}'; END IF;
 UPDATE aimw_preview.jobs SET mode=p_mode,status='queued',uploaded_at=clock_timestamp()
 WHERE id=p_id RETURNING * INTO j;
 RETURN to_jsonb(j);
END;
$$;

CREATE FUNCTION public.aimw_wp_status(p_owner uuid, p_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
 SELECT to_jsonb(j) || CASE
   WHEN j.status='running' AND j.lease_until<=statement_timestamp()
     THEN jsonb_build_object('status',CASE WHEN j.attempts=2 THEN 'failed' ELSE 'queued' END)
   ELSE '{}'::jsonb END
 FROM aimw_preview.jobs AS j
 WHERE j.id=p_id AND j.owner_id=p_owner AND public.aimw_wp_allowed(p_owner);
$$;

CREATE FUNCTION public.aimw_wp_claim()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE j aimw_preview.jobs;
BEGIN
 -- One live worker globally. Serialize claims to make the capacity check atomic.
 PERFORM pg_advisory_xact_lock(83660181873713);
 UPDATE aimw_preview.jobs
 SET status='failed',lease_id=NULL,lease_until=NULL
 WHERE (status='running' AND lease_until <= clock_timestamp() AND attempts=2)
    OR (status IN ('queued','running') AND NOT public.aimw_wp_allowed(owner_id));
 IF EXISTS (SELECT 1 FROM aimw_preview.jobs WHERE status='running' AND lease_until>clock_timestamp())
   THEN RETURN NULL; END IF;
 WITH next_job AS (
   SELECT id FROM aimw_preview.jobs
   WHERE attempts<2 AND public.aimw_wp_allowed(owner_id)
     AND (status='queued' OR (status='running' AND lease_until<=clock_timestamp()))
   ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
 )
 UPDATE aimw_preview.jobs AS picked
 SET status='running',attempts=picked.attempts+1,lease_id=pg_catalog.gen_random_uuid(),
     lease_until=clock_timestamp()+interval '8 minutes'
 FROM next_job WHERE picked.id=next_job.id RETURNING picked.* INTO j;
 IF NOT FOUND THEN RETURN NULL; END IF;
 RETURN to_jsonb(j);
END;
$$;

CREATE FUNCTION public.aimw_wp_lease(p_id uuid,p_lease uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
 SELECT to_jsonb(j) FROM aimw_preview.jobs AS j
 WHERE j.id=p_id AND j.lease_id=p_lease AND j.status='running' AND j.lease_until>statement_timestamp()
   AND public.aimw_wp_allowed(j.owner_id);
$$;

CREATE FUNCTION public.aimw_wp_finish(p_id uuid,p_lease uuid,p_failed boolean,p_analysis jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
 j aimw_preview.jobs;
 complete_stems integer;
BEGIN
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id FOR UPDATE;
 IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
 IF NOT public.aimw_wp_allowed(j.owner_id) THEN RETURN '{"error":"stale_lease"}'; END IF;
 IF j.status='succeeded' AND j.completed_lease_id=p_lease THEN RETURN to_jsonb(j); END IF;
 IF j.status<>'running' OR j.lease_id IS DISTINCT FROM p_lease OR j.lease_until <= clock_timestamp()
   THEN RETURN '{"error":"stale_lease"}'; END IF;
 IF p_failed IS TRUE THEN
   UPDATE aimw_preview.jobs SET status='failed',lease_id=NULL,lease_until=NULL
   WHERE id=p_id RETURNING * INTO j;
   RETURN to_jsonb(j);
 END IF;
 IF p_analysis IS NULL OR jsonb_typeof(p_analysis) <> 'object' OR pg_column_size(p_analysis)>65536
   THEN RETURN '{"error":"bad_input"}'; END IF;
 IF j.mode='stems' THEN
   SELECT count(*) INTO complete_stems FROM storage.objects o
   WHERE o.bucket_id='aimw-workspace-preview'
     AND o.name=ANY(ARRAY[
       j.id::text || '/' || p_lease::text || '/vocals.mp3',
       j.id::text || '/' || p_lease::text || '/drums.mp3',
       j.id::text || '/' || p_lease::text || '/bass.mp3',
       j.id::text || '/' || p_lease::text || '/other.mp3'
     ])
     AND CASE WHEN o.metadata->>'size' ~ '^[0-9]{1,8}$'
       THEN (o.metadata->>'size')::integer BETWEEN 1 AND 20971520 ELSE false END
     AND o.metadata->>'mimetype' IN ('audio/mpeg','audio/mp3');
   IF complete_stems <> 4 THEN RETURN '{"error":"missing_upload"}'; END IF;
 END IF;
 UPDATE aimw_preview.jobs SET status='succeeded',completed_lease_id=p_lease,
   analysis=p_analysis,lease_id=NULL,lease_until=NULL
 WHERE id=p_id RETURNING * INTO j;
 RETURN to_jsonb(j);
END;
$$;

REVOKE ALL ON FUNCTION public.aimw_wp_allowed(uuid),
 public.aimw_wp_prepare(uuid,text,integer), public.aimw_wp_submit(uuid,uuid,text),
 public.aimw_wp_status(uuid,uuid),public.aimw_wp_claim(),public.aimw_wp_lease(uuid,uuid),
 public.aimw_wp_finish(uuid,uuid,boolean,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aimw_wp_allowed(uuid),
 public.aimw_wp_prepare(uuid,text,integer), public.aimw_wp_submit(uuid,uuid,text),
 public.aimw_wp_status(uuid,uuid),public.aimw_wp_claim(),public.aimw_wp_lease(uuid,uuid),
 public.aimw_wp_finish(uuid,uuid,boolean,jsonb) TO service_role;
COMMIT;
