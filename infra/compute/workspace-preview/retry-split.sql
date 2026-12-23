-- Isolated Preview project oogttovmbltsdoysfqun ONLY. Apply after split.sql.
-- Replacing functions preserves the existing data, roles and grants.
BEGIN;

CREATE OR REPLACE FUNCTION public.aimw_wp_prepare_split(p_owner uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j aimw_preview.jobs;
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 PERFORM pg_advisory_xact_lock(83660181873712);
 SELECT * INTO j FROM aimw_preview.jobs WHERE owner_id=p_owner AND source_key='audius-gJx2lqp' FOR UPDATE;
 IF FOUND THEN
   IF j.status='failed' AND NOT j.split_import THEN
     UPDATE aimw_preview.jobs SET mode='quick',status='queued',attempts=0,split_import=true
       WHERE id=j.id RETURNING * INTO j;
   ELSIF j.status='failed' AND j.split_import AND j.attempts<2 THEN
     -- Explicit repeat import retries the same verified source within its limit.
     UPDATE aimw_preview.jobs SET status='queued'
       WHERE id=j.id RETURNING * INTO j;
   END IF;
   RETURN to_jsonb(j);
 END IF;
 IF (SELECT count(*) FROM aimw_preview.jobs WHERE source_key='audius-gJx2lqp')>=2
 THEN RETURN '{"error":"capacity"}'; END IF;
 INSERT INTO aimw_preview.jobs(owner_id,original_suffix,expected_bytes,source_key,mode,status,split_import)
 VALUES(p_owner,'.wav',9671866,'audius-gJx2lqp','quick','queued',true) RETURNING * INTO j;
 RETURN to_jsonb(j);
END $$;

CREATE OR REPLACE FUNCTION public.aimw_wp_select_split(p_owner uuid,p_id uuid,p_stems text[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j aimw_preview.jobs; child aimw_preview.jobs; available jsonb; missing text[];
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 IF p_stems IS NULL OR cardinality(p_stems)>4 OR
    NOT (p_stems <@ ARRAY['vocals','drums','bass','other']::text[]) OR
    cardinality(p_stems)<>(SELECT count(DISTINCT s) FROM unnest(p_stems) s)
 THEN RETURN '{"error":"bad_input"}'; END IF;
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id AND owner_id=p_owner AND source_key='audius-gJx2lqp' FOR UPDATE;
 IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
 IF j.status<>'succeeded' THEN RETURN '{"error":"conflict"}'; END IF;
 -- Reap only exhausted expired children for this locked parent. Retryable
 -- children remain available to the global worker claim.
 UPDATE aimw_preview.jobs SET status='failed',lease_id=NULL,lease_until=NULL
 WHERE parent_id=j.id AND status='running' AND attempts=2
   AND lease_until<=clock_timestamp();
 SELECT * INTO child FROM aimw_preview.jobs WHERE parent_id=j.id AND status IN ('queued','running');
 IF FOUND THEN
   IF child.target_stems @> p_stems AND child.target_stems <@ p_stems
   THEN RETURN jsonb_build_object('pending',true,'jobId',child.id); END IF;
   RETURN '{"error":"conflict"}';
 END IF;
 available:=aimw_preview.split_assets(j.id);
 SELECT ARRAY(SELECT s FROM unnest(p_stems) s WHERE NOT (available ? s)) INTO missing;
 IF cardinality(missing)=0 THEN
   UPDATE aimw_preview.jobs SET visible_stems=p_stems WHERE id=j.id;
   RETURN '{"pending":false}';
 END IF;
 IF (SELECT count(*) FROM aimw_preview.jobs WHERE parent_id=j.id)>=8 THEN RETURN '{"error":"capacity"}'; END IF;
 INSERT INTO aimw_preview.jobs(owner_id,original_suffix,expected_bytes,parent_id,requested_stems,target_stems,mode,status,uploaded_at)
 VALUES(j.owner_id,j.original_suffix,j.expected_bytes,j.id,missing,p_stems,'stems','queued',j.uploaded_at)
 RETURNING * INTO child;
 RETURN jsonb_build_object('pending',true,'jobId',child.id);
END $$;

CREATE OR REPLACE FUNCTION public.aimw_wp_split_state(p_owner uuid,p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j aimw_preview.jobs; last_status text;
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id AND owner_id=p_owner AND source_key='audius-gJx2lqp';
 IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
 SELECT CASE WHEN status='running' AND lease_until<=statement_timestamp()
     THEN CASE WHEN attempts=2 THEN 'failed' ELSE 'queued' END ELSE status END
 INTO last_status FROM aimw_preview.jobs WHERE parent_id=j.id ORDER BY created_at DESC,id DESC LIMIT 1;
 RETURN to_jsonb(j) || CASE
   WHEN j.status='running' AND j.lease_until<=statement_timestamp()
     THEN jsonb_build_object('status',CASE WHEN j.attempts=2 THEN 'failed' ELSE 'queued' END)
   ELSE '{}'::jsonb END
 || jsonb_build_object('selection_status',last_status,'cached_assets',aimw_preview.split_assets(j.id));
END $$;

COMMIT;
