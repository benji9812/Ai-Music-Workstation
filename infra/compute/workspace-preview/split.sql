-- Isolated Preview only (oogttovmbltsdoysfqun), additive; no production data.
BEGIN;
ALTER TABLE aimw_preview.jobs
 ADD COLUMN parent_id uuid REFERENCES aimw_preview.jobs(id),
 ADD COLUMN requested_stems text[],
 ADD COLUMN target_stems text[],
 ADD COLUMN visible_stems text[] NOT NULL DEFAULT '{}',
 ADD COLUMN split_import boolean NOT NULL DEFAULT false,
 ADD CONSTRAINT aimw_split_child CHECK (
   (parent_id IS NULL AND requested_stems IS NULL AND target_stems IS NULL) OR
   (parent_id IS NOT NULL AND source_key IS NULL AND mode='stems'
     AND cardinality(requested_stems) BETWEEN 1 AND 4 AND requested_stems <@ target_stems
     AND target_stems <@ ARRAY['vocals','drums','bass','other']::text[])
 );
CREATE INDEX aimw_split_jobs ON aimw_preview.jobs(parent_id,created_at DESC);
CREATE UNIQUE INDEX aimw_split_one_active ON aimw_preview.jobs(parent_id)
 WHERE parent_id IS NOT NULL AND status IN ('queued','running');

CREATE FUNCTION public.aimw_wp_prepare_split(p_owner uuid)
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
   END IF;
   RETURN to_jsonb(j);
 END IF;
 IF (SELECT count(*) FROM aimw_preview.jobs WHERE source_key='audius-gJx2lqp')>=2
 THEN RETURN '{"error":"capacity"}'; END IF;
 INSERT INTO aimw_preview.jobs(owner_id,original_suffix,expected_bytes,source_key,mode,status,split_import)
 VALUES(p_owner,'.wav',9671866,'audius-gJx2lqp','quick','queued',true) RETURNING * INTO j;
 RETURN to_jsonb(j);
END $$;

CREATE FUNCTION aimw_preview.split_assets(p_parent uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT coalesce(jsonb_object_agg(stem,path),'{}') FROM (
  SELECT DISTINCT ON (stem) stem,
   j.id::text || '/' || j.completed_lease_id::text || '/' || stem || '.mp3' AS path
  FROM aimw_preview.jobs j
  CROSS JOIN LATERAL unnest(coalesce(j.requested_stems,ARRAY['vocals','drums','bass','other']::text[])) stem
  WHERE (j.id=p_parent OR j.parent_id=p_parent) AND j.mode='stems' AND j.status='succeeded'
  ORDER BY stem,j.created_at DESC,j.id DESC
 ) available;
$$;
REVOKE ALL ON FUNCTION aimw_preview.split_assets(uuid) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.aimw_wp_select_split(p_owner uuid,p_id uuid,p_stems text[])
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

CREATE FUNCTION public.aimw_wp_split_state(p_owner uuid,p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j aimw_preview.jobs; last_status text;
BEGIN
 IF NOT public.aimw_wp_allowed(p_owner) THEN RETURN '{"error":"denied"}'; END IF;
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id AND owner_id=p_owner AND source_key='audius-gJx2lqp';
 IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
 SELECT status INTO last_status FROM aimw_preview.jobs WHERE parent_id=j.id ORDER BY created_at DESC,id DESC LIMIT 1;
 RETURN to_jsonb(j) || jsonb_build_object('selection_status',last_status,'cached_assets',aimw_preview.split_assets(j.id));
END $$;

-- Existing four-stem and quick jobs retain their existing RPC. New children finish here.
CREATE FUNCTION public.aimw_wp_finish_split(p_id uuid,p_lease uuid,p_failed boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE j aimw_preview.jobs; parent aimw_preview.jobs; complete integer;
BEGIN
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id AND parent_id IS NOT NULL;
 IF NOT FOUND THEN RETURN '{"error":"not_found"}'; END IF;
 SELECT * INTO parent FROM aimw_preview.jobs WHERE id=j.parent_id AND owner_id=j.owner_id FOR UPDATE;
 IF NOT FOUND OR NOT public.aimw_wp_allowed(j.owner_id) THEN RETURN '{"error":"stale_lease"}'; END IF;
 SELECT * INTO j FROM aimw_preview.jobs WHERE id=p_id FOR UPDATE;
 IF j.status='succeeded' AND j.completed_lease_id=p_lease THEN RETURN to_jsonb(j); END IF;
 IF j.status<>'running' OR j.lease_id IS DISTINCT FROM p_lease OR j.lease_until<=clock_timestamp()
 THEN RETURN '{"error":"stale_lease"}'; END IF;
 IF p_failed THEN
   UPDATE aimw_preview.jobs SET status='failed',lease_id=NULL,lease_until=NULL WHERE id=p_id RETURNING * INTO j;
   RETURN to_jsonb(j);
 END IF;
 SELECT count(*) INTO complete FROM storage.objects o
 WHERE o.bucket_id='aimw-workspace-preview'
   AND o.name=ANY(ARRAY(SELECT j.id::text||'/'||p_lease::text||'/'||s||'.mp3' FROM unnest(j.requested_stems) s))
   AND CASE WHEN o.metadata->>'size' ~ '^[0-9]{1,8}$'
     THEN (o.metadata->>'size')::integer BETWEEN 1 AND 20971520 ELSE false END
   AND o.metadata->>'mimetype' IN ('audio/mpeg','audio/mp3');
 IF complete<>cardinality(j.requested_stems) THEN RETURN '{"error":"missing_upload"}'; END IF;
 UPDATE aimw_preview.jobs SET status='succeeded',completed_lease_id=p_lease,lease_id=NULL,lease_until=NULL,analysis=parent.analysis
   WHERE id=p_id RETURNING * INTO j;
 UPDATE aimw_preview.jobs SET visible_stems=j.target_stems WHERE id=parent.id;
 RETURN to_jsonb(j);
END $$;
REVOKE ALL ON FUNCTION public.aimw_wp_prepare_split(uuid), public.aimw_wp_select_split(uuid,uuid,text[]),
 public.aimw_wp_split_state(uuid,uuid),public.aimw_wp_finish_split(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.aimw_wp_prepare_split(uuid), public.aimw_wp_select_split(uuid,uuid,text[]),
 public.aimw_wp_split_state(uuid,uuid),public.aimw_wp_finish_split(uuid,uuid,boolean) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
