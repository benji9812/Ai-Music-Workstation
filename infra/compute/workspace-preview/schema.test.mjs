import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const { PGlite } = await import(process.env.AIMW_PGLITE_MODULE || "@electric-sql/pglite");
const db = new PGlite();
const sql = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
const bucket = "aimw-workspace-preview";
const ownerA = randomUUID(), ownerB = randomUUID(), stranger = randomUUID();

async function one(query, values = []) {
  const { rows } = await db.query(query, values);
  assert.equal(rows.length, 1);
  return Object.values(rows[0])[0];
}

async function object(path, size, mime = "audio/mpeg") {
  await db.query(
    "INSERT INTO storage.objects VALUES ($1,$2,jsonb_build_object('size',$3::int,'mimetype',$4::text))",
    [bucket, path, size, mime],
  );
}

try {
  // Test storage/auth contracts using fake tables only. No Supabase connection.
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth; CREATE SCHEMA storage;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE TABLE storage.buckets (
      id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]
    );
    CREATE TABLE storage.objects (
      bucket_id text, name text, metadata jsonb, PRIMARY KEY(bucket_id,name)
    );
    ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
    ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
    GRANT USAGE ON SCHEMA storage TO anon,authenticated;
    GRANT SELECT ON storage.objects TO anon,authenticated;
    CREATE POLICY test_other_policy ON storage.objects FOR SELECT TO authenticated USING (true);
  `);
  await db.exec(sql);
  for (const migration of ["catalog.sql", "split.sql"]) {
    await db.exec(await readFile(new URL(migration, import.meta.url), "utf8"));
  }
  const preflightSQL = await readFile(new URL("preflight.sql", import.meta.url), "utf8");
  const preflight = async (libraryInstalled = false) => {
    const results = await db.exec(preflightSQL);
    const row = results.find(result => result.rows.length === 1)?.rows[0];
    assert.ok(row);
    assert.equal(Number(row.rpc_count), libraryInstalled ? 14 : 13);
    assert.equal(Number(row.service_execute_count), libraryInstalled ? 14 : 13);
    assert.equal(Number(row.client_execute_count), 0);
    assert.equal(Number(row.rls_tables), libraryInstalled ? 3 : 2);
    assert.equal(Number(row.client_read_count), 0);
    assert.equal(row.bucket_public, false);
    assert.equal(Number(row.bucket_bytes), 20971520);
    assert.equal(Number(row.restrictive_policies), 1);
    return [row.bounded_reimport_installed, row.expiry_status_installed];
  };
  assert.deepEqual(await preflight(), [false, false]);
  await db.exec(await readFile(new URL("retry-split.sql", import.meta.url), "utf8"));
  assert.deepEqual(await preflight(), [true, true]);
  await db.query("INSERT INTO auth.users VALUES ($1),($2),($3)", [ownerA,ownerB,stranger]);
  assert.equal(await one("SELECT public.aimw_wp_allowed($1)", [ownerA]), false);
  assert.equal((await one("SELECT public.aimw_wp_prepare($1,'.mp3',1024)", [stranger])).error, "denied");
  await db.query("INSERT INTO aimw_preview.allowed_accounts VALUES ($1),($2)", [ownerA,ownerB]);

  assert.equal(await one("SELECT has_function_privilege('authenticated','public.aimw_wp_prepare(uuid,text,integer)','EXECUTE')"), false);
  assert.equal(await one("SELECT has_function_privilege('service_role','public.aimw_wp_prepare(uuid,text,integer)','EXECUTE')"), true);
  assert.equal(await one("SELECT has_schema_privilege('authenticated','aimw_preview','USAGE')"), false);
  assert.equal(await one("SELECT public FROM storage.buckets WHERE id=$1", [bucket]), false);
  assert.equal((await one("SELECT public.aimw_wp_prepare($1,'.mp3',20971521)", [ownerA])).error, "bad_input");

  const a = await one("SELECT public.aimw_wp_prepare($1,'.mp3',1024)", [ownerA]);
  const b = await one("SELECT public.aimw_wp_prepare($1,'.wav',2048)", [ownerB]);
  assert.equal(a.status, "uploading");
  assert.equal(await one("SELECT public.aimw_wp_status($1,$2)", [ownerB,a.id]), null);
  assert.equal((await one("SELECT public.aimw_wp_submit($1,$2,'quick')", [ownerB,a.id])).error, "not_found");
  assert.equal((await one("SELECT public.aimw_wp_submit($1,$2,'stems')", [ownerA,a.id])).error,"missing_upload");
  await object(a.id + "/input.mp3",1024);
  await object(b.id + "/input.wav",2048,"audio/wav");
  await db.exec("SET ROLE authenticated");
  assert.equal(await one("SELECT count(*)::int FROM storage.objects"),0);
  await db.exec("RESET ROLE");
  assert.equal((await one("SELECT public.aimw_wp_submit($1,$2,'stems')", [ownerA,a.id])).status,"queued");
  assert.equal((await one("SELECT public.aimw_wp_submit($1,$2,'quick')", [ownerB,b.id])).status,"queued");
  assert.equal((await one("SELECT public.aimw_wp_submit($1,$2,'quick')", [ownerA,a.id])).error,"conflict");

  const first = await one("SELECT public.aimw_wp_claim()");
  assert.equal(first.id,a.id);
  assert.equal(await one("SELECT public.aimw_wp_claim()"),null);
  await db.query("UPDATE aimw_preview.jobs SET lease_until=now()-interval '2 seconds' WHERE id=$1",[a.id]);
  assert.equal((await one("SELECT public.aimw_wp_status($1,$2)",[ownerA,a.id])).status,"queued");
  const second = await one("SELECT public.aimw_wp_claim()");
  assert.equal(second.id,a.id);
  assert.notEqual(first.lease_id,second.lease_id);
  const meta = {durationSeconds:8,bpm:120,key:"C major"};
  assert.equal((await one("SELECT public.aimw_wp_finish($1,$2,false,$3)", [a.id,first.lease_id,meta])).error,"stale_lease");
  for (const stem of ["vocals","drums","bass","other"]) await object(a.id+"/"+first.lease_id+"/"+stem+".mp3",1024);
  assert.equal((await one("SELECT public.aimw_wp_finish($1,$2,false,$3)", [a.id,second.lease_id,meta])).error,"missing_upload");
  for (const stem of ["vocals","drums","bass","other"]) await object(a.id+"/"+second.lease_id+"/"+stem+".mp3",1024);
  const done = await one("SELECT public.aimw_wp_finish($1,$2,false,$3)", [a.id,second.lease_id,meta]);
  assert.equal(done.status, "succeeded");
  assert.equal(done.completed_lease_id,second.lease_id);

  const otherLease = await one("SELECT public.aimw_wp_claim()");
  assert.equal(otherLease.id,b.id);
  await db.query("DELETE FROM aimw_preview.allowed_accounts WHERE user_id=$1", [ownerB]);
  assert.equal(await one("SELECT public.aimw_wp_status($1,$2)", [ownerB,b.id]),null);
  assert.equal(await one("SELECT public.aimw_wp_lease($1,$2)", [b.id,otherLease.lease_id]),null);
  assert.equal((await one("SELECT public.aimw_wp_finish($1,$2,false,$3)", [b.id,otherLease.lease_id,meta])).error,"stale_lease");
  assert.equal(await one("SELECT public.aimw_wp_claim()"),null);
  const c = await one("SELECT public.aimw_wp_prepare($1,'.mp3',4)", [ownerA]);
  const d = await one("SELECT public.aimw_wp_prepare($1,'.mp3',4)", [ownerA]);
  assert.equal(c.status,"uploading");
  assert.equal(d.status,"uploading");
  assert.equal((await one("SELECT public.aimw_wp_prepare($1,'.mp3',4)", [ownerA])).error,"capacity");
  // Finish the revoked user's synthetic fixture before re-allowlisting for this owner check.
  await db.query("UPDATE aimw_preview.jobs SET status='failed',lease_id=NULL,lease_until=NULL WHERE id=$1", [b.id]);
  await db.query("INSERT INTO aimw_preview.allowed_accounts VALUES ($1)", [ownerB]);
  const catalog = await one("SELECT public.aimw_wp_prepare_split($1)", [ownerA]);
  assert.equal(catalog.mode, "quick");
  const source = await one("SELECT public.aimw_wp_claim()");
  assert.equal(source.id, catalog.id);
  await object(catalog.id + "/input.wav", 9671866, "audio/wav");
  assert.equal((await one("SELECT public.aimw_wp_catalog_uploaded($1,$2)", [catalog.id,source.lease_id])).status, "running");
  assert.equal((await one("SELECT public.aimw_wp_finish($1,$2,false,$3)", [catalog.id,source.lease_id,meta])).status, "succeeded");

  const select = (owner, stems) => one("SELECT public.aimw_wp_select_split($1,$2,$3::text[])", [owner,catalog.id,stems]);
  const status = () => one("SELECT public.aimw_wp_split_state($1,$2)", [ownerA,catalog.id]);
  assert.deepEqual((await status()).visible_stems, []);
  assert.deepEqual((await status()).cached_assets, {});
  assert.equal((await select(ownerB, ["vocals"])).error, "not_found");
  assert.equal((await select(ownerA, ["vocals","vocals"])).error, "bad_input");
  assert.equal((await select(ownerA, ["vocals"])).pending, true);
  const child = await one("SELECT public.aimw_wp_claim()");
  assert.equal(child.parent_id, catalog.id);
  assert.deepEqual(child.requested_stems, ["vocals"]);
  const finish = () => one("SELECT public.aimw_wp_finish_split($1,$2,false)", [child.id,child.lease_id]);
  assert.equal((await finish()).error, "missing_upload");
  await object(child.id + "/" + child.lease_id + "/vocals.mp3", 1024);
  assert.equal((await finish()).status, "succeeded");
  assert.deepEqual((await status()).visible_stems, ["vocals"]);
  assert.equal((await one("SELECT public.aimw_wp_split_state($1,$2)", [ownerB,catalog.id])).error, "not_found");
  const firstVoice = (await status()).cached_assets.vocals;
  const addBass = await select(ownerA, ["vocals","bass"]);
  assert.equal(addBass.pending, true);
  assert.deepEqual(await select(ownerA, ["bass","vocals"]), addBass);
  assert.equal((await select(ownerA, ["drums"])).error, "conflict");
  const bass = await one("SELECT public.aimw_wp_claim()");
  assert.deepEqual(bass.requested_stems, ["bass"]);
  assert.deepEqual((await status()).visible_stems, ["vocals"]);
  await db.query("UPDATE aimw_preview.jobs SET lease_until=now()-interval '1 minute' WHERE id=$1", [bass.id]);
  const resumed = await one("SELECT public.aimw_wp_claim()");
  assert.equal(resumed.id,bass.id);
  assert.notEqual(resumed.lease_id,bass.lease_id);
  const finishBass = lease => one("SELECT public.aimw_wp_finish_split($1,$2,false)",[bass.id,lease]);
  assert.equal((await finishBass(bass.lease_id)).error, "stale_lease");
  await object(bass.id + "/" + resumed.lease_id + "/bass.mp3", 1024);
  assert.equal((await finishBass(resumed.lease_id)).status, "succeeded");
  assert.deepEqual((await status()).visible_stems, ["vocals","bass"]);
  assert.equal((await status()).cached_assets.vocals,firstVoice);
  assert.equal((await select(ownerA, [])).pending, false);
  assert.deepEqual((await status()).visible_stems, []);
  assert.equal((await select(ownerA, ["vocals"])).pending, false);
  assert.deepEqual((await status()).visible_stems, ["vocals"]);
  assert.equal(await one("SELECT count(*)::int FROM aimw_preview.jobs WHERE parent_id=$1", [catalog.id]), 2);
  assert.equal((await status()).cached_assets.vocals,firstVoice);
  assert.equal(await one("SELECT public.aimw_wp_claim()"),null);
  // An exhausted child must stop blocking cached selection even if the PC
  // is offline and no worker has yet reclaimed its lease.
  const drumsRequest = await select(ownerA, ["drums"]);
  assert.equal(drumsRequest.pending, true);
  const drums = await one("SELECT public.aimw_wp_claim()");
  const expire = id => db.query("UPDATE aimw_preview.jobs SET lease_until=now()-interval '1 minute' WHERE id=$1", [id]);
  await expire(drums.id);
  assert.equal((await status()).selection_status, "queued");
  const drumsRetry = await one("SELECT public.aimw_wp_claim()");
  assert.equal(drumsRetry.id, drums.id);
  await expire(drumsRetry.id);
  assert.equal((await status()).selection_status, "failed");
  assert.equal((await select(ownerA, ["vocals"])).pending, false);
  assert.deepEqual((await status()).visible_stems, ["vocals"]);
  assert.equal((await status()).cached_assets.vocals, firstVoice);
  assert.equal((await one("SELECT public.aimw_wp_finish_split($1,$2,false)",[drums.id,drumsRetry.lease_id])).error, "stale_lease");

  // A transient failure can retry the same verified original, once, without
  // resetting its attempt counter or creating another parent job.
  const otherCatalog = await one("SELECT public.aimw_wp_prepare_split($1)", [ownerB]);
  const attempt = await one("SELECT public.aimw_wp_claim()");
  assert.equal(attempt.id, otherCatalog.id);
  await object(otherCatalog.id + "/input.wav", 9671866, "audio/wav");
  await one("SELECT public.aimw_wp_catalog_uploaded($1,$2)", [otherCatalog.id,attempt.lease_id]);
  await one("SELECT public.aimw_wp_finish($1,$2,true,NULL)", [otherCatalog.id,attempt.lease_id]);
  const retry = await one("SELECT public.aimw_wp_prepare_split($1)", [ownerB]);
  assert.equal(retry.id, otherCatalog.id);
  assert.equal(retry.status, "queued");
  assert.equal(retry.attempts, 1);
  assert.ok(retry.uploaded_at);
  const secondAttempt = await one("SELECT public.aimw_wp_claim()");
  assert.equal(secondAttempt.id, otherCatalog.id);
  assert.equal(secondAttempt.attempts, 2);
  assert.notEqual(secondAttempt.lease_id, attempt.lease_id);
  await one("SELECT public.aimw_wp_finish($1,$2,true,NULL)", [otherCatalog.id,secondAttempt.lease_id]);
  const exhausted = await one("SELECT public.aimw_wp_prepare_split($1)", [ownerB]);
  assert.equal(exhausted.status, "failed");
  assert.equal(exhausted.attempts, 2);
  assert.equal(await one("SELECT public.aimw_wp_claim()"),null);
  assert.equal((await one("SELECT public.aimw_wp_split_state($1,$2)", [ownerA,otherCatalog.id])).error,"not_found");
  for (const role of ["anon", "authenticated"]) {
    assert.equal(await one("SELECT has_function_privilege($1,'public.aimw_wp_prepare_split(uuid)','EXECUTE')", [role]), false);
    assert.equal(await one("SELECT has_function_privilege($1,'public.aimw_wp_split_state(uuid,uuid)','EXECUTE')", [role]), false);
    assert.equal(await one("SELECT has_function_privilege($1,'public.aimw_wp_select_split(uuid,uuid,text[])','EXECUTE')", [role]), false);
  }

  await db.exec(await readFile(new URL("library.sql", import.meta.url), "utf8"));
  assert.deepEqual(await preflight(true), [true, true]);
  const library = (owner, action, id, fields = {}) => one(
    "SELECT public.aimw_wp_library($1,$2,$3,$4::jsonb)", [owner,action,id,JSON.stringify(fields)]);
  const entry = await library(ownerA,"ensure",catalog.id);
  assert.equal(entry.title,"Vocal Sample 37");
  assert.equal(entry.revision,1);
  assert.deepEqual(await library(ownerB,"list",null),[]);
  assert.equal((await library(ownerB,"patch",catalog.id,{revision:1,title:"wrong"})).error,"not_found");
  assert.equal((await library(stranger,"list",null)).error,"denied");
  assert.equal((await library(ownerA,"ensure",child.id)).error,"not_found");
  const sections=[{label:"Intro",start:0.125,end:1.75},{label:"Verse",start:1.75,end:3}];
  const changed=await library(ownerA,"patch",catalog.id,{revision:1,title:"My mix",sections});
  assert.equal(changed.revision,2);
  assert.deepEqual(changed.sections,sections);
  assert.equal((await library(ownerA,"ensure",catalog.id)).title,"My mix");
  assert.equal((await library(ownerA,"patch",catalog.id,{revision:1,title:"stale"})).error,"conflict");
  assert.equal((await library(ownerA,"patch",catalog.id,{revision:2,sections:[{label:"Bad",start:3,end:2}]})).error,"bad_input");
  const otherJob = randomUUID();
  await db.query("INSERT INTO aimw_preview.jobs(id,owner_id,original_suffix,expected_bytes,status,mode,uploaded_at,completed_lease_id,analysis) VALUES($1,$2,'.wav',1024,'succeeded','quick',now(),$3,$4)",[otherJob,ownerA,randomUUID(),meta]);
  const secondEntry=await library(ownerA,"ensure",otherJob,{title:"Second fixture",artist:"Synthetic"});
  assert.equal(secondEntry.revision,1);
  assert.equal((await library(ownerA,"list",null)).length,2);
  const reopened=(await library(ownerA,"list",null)).find(row=>row.job_id===catalog.id);
  assert.deepEqual(reopened.sections,sections);
  assert.equal(reopened.title,"My mix");
  const emptied=await library(ownerA,"patch",catalog.id,{revision:2,sections:[]});
  assert.deepEqual(emptied.sections,[]);
  assert.equal((await library(ownerA,"remove",catalog.id,{revision:3})).removed,true);
  assert.equal((await library(ownerA,"list",null)).length,1);
  assert.equal((await status()).cached_assets.vocals,firstVoice);
  for (const role of ["anon","authenticated"]) {
    assert.equal(await one("SELECT has_function_privilege($1,'public.aimw_wp_library(uuid,text,uuid,jsonb)','EXECUTE')",[role]),false);
    assert.equal(await one("SELECT has_table_privilege($1,'aimw_preview.library_entries','SELECT')",[role]),false);
  }
  assert.equal(await one("SELECT has_function_privilege('service_role','public.aimw_wp_library(uuid,text,uuid,jsonb)','EXECUTE')"),true);
  console.log("Library verified: independent saved songs, edits, empty sections, conflict protection and cross-account denial.");
  console.log("Isolated SQL verified: owner/lease protection, bounded recovery, queue limits, and optional stems with cached reuse.");
} finally {
  await db.close();
}
