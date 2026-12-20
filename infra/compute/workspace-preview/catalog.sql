-- Isolated Preview project oogttovmbltsdoysfqun ONLY. No production migration.
BEGIN;
ALTER TABLE aimw_preview.jobs ADD COLUMN source_key text
 CHECK (source_key IS NULL OR source_key='audius-gJx2lqp');
CREATE UNIQUE INDEX aimw_preview_one_catalog_fixture_per_account
 ON aimw_preview.jobs(owner_id, source_key) WHERE source_key IS NOT NULL;

CREATE FUNCTION public.aimw_wp_prepare_catalog(p_owner uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE j aimw_preview.jobs;
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 PERFORM pg_advisory_xact_lock(83660181873712);
 SELECT * INTO j FROM aimw_preview.jobs WHERE owner_id=p_owner AND source_key='audius-gJx2lqp';
 IF FOUND THEN RETURN to_jsonb(j); END IF;
 IF (SELECT count(*) FROM aimw_preview.jobs WHERE source_key IS NOT NULL) >= 2
   OR (SELECT count(*) FROM aimw_preview.jobs WHERE owner_id=p_owner
       AND status IN ('uploading','queued','running')) >= 2
   THEN RETURN '{"error":"capacity"}'; END IF;
 INSERT INTO aimw_preview.jobs (owner_id, original_suffix, expected_bytes, source_key, mode, status)
 VALUES (p_owner, '.wav', 9671866, 'audius-gJx2lqp', 'stems', 'queued') RETURNING * INTO j;
 RETURN to_jsonb(j);
END;
$$;

CREATE FUNCTION public.aimw_wp_catalog_uploaded(p_id uuid,p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE j aimw_preview.jobs;
BEGIN
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id AND lease_id=p_lease
   AND lease_until>clock_timestamp() AND status='running' AND source_key='audius-gJx2lqp'
   AND public.aimw_wp_allowed(owner_id) FOR UPDATE;
 IF NOT FOUND THEN RETURN '{"error":"stale_lease"}'; END IF;
 IF NOT EXISTS (
   SELECT 1 FROM storage.objects WHERE bucket_id='aimw-workspace-preview'
    AND name=j.id::text || '/input.wav' AND metadata->>'size'=j.expected_bytes::text
    AND metadata->>'mimetype' IN ('audio/wav','audio/wave','audio/x-wav','audio/vnd.wave')
 ) THEN RETURN '{"error":"missing_upload"}'; END IF;
 UPDATE aimw_preview.jobs SET uploaded_at=coalesce(uploaded_at,clock_timestamp())
 WHERE id=p_id RETURNING * INTO j;
 RETURN to_jsonb(j);
END;
$$;

REVOKE ALL ON FUNCTION public.aimw_wp_prepare_catalog(uuid), public.aimw_wp_catalog_uploaded(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aimw_wp_prepare_catalog(uuid), public.aimw_wp_catalog_uploaded(uuid,uuid) TO service_role;
COMMIT;
