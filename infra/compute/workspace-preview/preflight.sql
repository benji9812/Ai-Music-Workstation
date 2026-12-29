-- Read-only preflight and postflight for the existing isolated split schema.
-- Verify project ref oogttovmbltsdoysfqun before running. Do not run on production.
BEGIN READ ONLY;
SELECT
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname LIKE 'aimw_wp_%') AS rpc_count,
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname LIKE 'aimw_wp_%'
     AND (has_function_privilege('anon',p.oid,'EXECUTE')
       OR has_function_privilege('authenticated',p.oid,'EXECUTE'))) AS client_execute_count,
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname LIKE 'aimw_wp_%'
     AND has_function_privilege('service_role',p.oid,'EXECUTE')) AS service_execute_count,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='aimw_preview' AND c.relkind='r' AND c.relrowsecurity) AS rls_tables,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='aimw_preview' AND c.relkind='r'
     AND (has_table_privilege('anon',c.oid,'SELECT')
       OR has_table_privilege('authenticated',c.oid,'SELECT'))) AS client_read_count,
  (SELECT public FROM storage.buckets WHERE id='aimw-workspace-preview') AS bucket_public,
  (SELECT file_size_limit FROM storage.buckets WHERE id='aimw-workspace-preview') AS bucket_bytes,
  (SELECT count(*) FROM pg_policies WHERE schemaname='storage' AND tablename='objects'
     AND policyname='aimw_workspace_preview_denies_direct_objects' AND permissive='RESTRICTIVE') AS restrictive_policies,
  (position('j.attempts<2' IN pg_get_functiondef('public.aimw_wp_prepare_split(uuid)'::regprocedure))>0) AS bounded_reimport_installed,
  (position('lease_until<=statement_timestamp()' IN pg_get_functiondef('public.aimw_wp_split_state(uuid,uuid)'::regprocedure))>0) AS expiry_status_installed;
ROLLBACK;
