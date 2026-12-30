import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {stripTypeScriptTypes} from "node:module";
const source = await readFile(new URL("./index.ts", import.meta.url), "utf8");
const {makeHandler} = await import("data:text/javascript;base64," +
  Buffer.from(stripTypeScriptTypes(source)).toString("base64"));

const testOrigin = "https://oogttovmbltsdoysfqun.supabase.co";
const webOrigin = "https://aimw-preview-for-tests.vercel.app";
const workerToken = "f".repeat(64);
const userA = "1".repeat(8) + "-1111-1111-1111-" + "1".repeat(12);
const userB = "2".repeat(8) + "-2222-2222-2222-" + "2".repeat(12);
const jobId = "3".repeat(8) + "-3333-3333-3333-" + "3".repeat(12);
const leaseId = "4".repeat(8) + "-4444-4444-4444-" + "4".repeat(12);
const job = {id: jobId, original_suffix: ".mp3", status: "running", mode: "stems",
  uploaded_at: "2026-01-01", lease_id: leaseId};
const config = {
  supabaseOrigin: testOrigin, webOrigin, anonKey: "test-anon-only", roleKey: "test-role-only",
  workerDigest: createHash("sha256").update(workerToken).digest("hex"),
};
const browser = (action, opts = {}) => new Request(
  testOrigin + "/functions/v1/workspace-preview/" + action, {
    method: opts.method ?? (opts.body ? "POST" : "GET"),
    headers: {
      "Origin": opts.origin ?? webOrigin, "Content-Type": "application/json",
      "Authorization": opts.auth ?? "Bearer aa.bb.cc",
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  },
);
const localWorker = (action, body, token = workerToken) => new Request(
  testOrigin + "/functions/v1/workspace-preview/" + action, {
    method: "POST",
    headers: {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
    body: JSON.stringify(body),
  },
);
function mockFetch(reply) {
  return async (url, opts) => {
    const target = new URL(url);
    assert.equal(target.origin, testOrigin);
    if (target.pathname === "/auth/v1/user") {
      assert.equal(opts.headers.apikey, config.anonKey);
      assert.notEqual(opts.headers.Authorization, "Bearer " + config.roleKey);
      const authenticated = opts.headers.Authorization === "Bearer aa.bb.cc" ? userA : userB;
      return Response.json({id: authenticated});
    }
    assert.equal(opts.headers.Authorization, "Bearer " + config.roleKey);
    assert.equal(opts.redirect, "error");
    return Response.json(reply(target.pathname, opts.body ? JSON.parse(opts.body) : {}, opts.headers));
  };
}

test("CORS is exact and off-project configuration fails before credential access", async () => {
  const never = () => assert.fail("Should not call backend");
  const handler = makeHandler(config, never);
  const good = await handler(browser("status", {method: "OPTIONS"}));
  assert.equal(good.status, 204);
  assert.equal(good.headers.get("Access-Control-Allow-Origin"), webOrigin);
  const hostile = await handler(browser("status", {method: "OPTIONS", origin: "https://other.invalid"}));
  assert.equal(hostile.status, 403);
  assert.equal(hostile.headers.get("Access-Control-Allow-Origin"), null);
  const disabled = makeHandler({...config, supabaseOrigin: "https://test-production.supabase.co"}, never);
  assert.equal((await disabled(browser("status"))).status, 503);
});

test("prepare authenticates owner, validates size and uses non-upsert signed object", async () => {
  const hits = [];
  const handler = makeHandler(config, mockFetch((path, body, headers) => {
    hits.push(path);
    if (path.endsWith("_allowed")) return true;
    if (path.endsWith("_prepare")) {
      assert.deepEqual(body, {p_owner: userA, p_suffix: ".mp3", p_size: 130});
      return {...job, status: "uploading"};
    }
    assert.equal(path, "/storage/v1/object/upload/sign/aimw-workspace-preview/" + jobId + "/input.mp3");
    assert.equal(headers["x-upsert"], undefined);
    assert.deepEqual(body, {});
    return {url: path.replace("/storage/v1", "") + "?token=TEST-ONLY"};
  }));
  const r = await handler(browser("prepare", {body: {name: "demo.mp3", sizeBytes: 130, mimeType: "audio/mpeg"}}));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {jobId, uploadUrl: testOrigin + hits.at(-1) + "?token=TEST-ONLY"});
  const bad = await handler(browser("prepare", {body: {name: "demo.mp3", sizeBytes: 20971521, mimeType: "audio/mpeg"}}));
  assert.equal(bad.status, 400);
  assert.equal(hits.filter((hit) => hit.endsWith("_prepare")).length, 1);
});

test("two identities cannot request each other's private signed asset", async () => {
  let signCount = 0;
  const handler = makeHandler(config, mockFetch((path, body) => {
    if (path.endsWith("_allowed")) return true;
    if (path.endsWith("_status")) {
      assert.equal(body.p_id, jobId);
      return body.p_owner === userA ? job : null;
    }
    signCount++;
    return {signedURL: path.replace("/storage/v1", "") + "?token=TEST-ONLY"};
  }));
  const unauthorized = await handler(browser("asset?jobId=" + jobId + "&kind=original", {auth: "Bearer dd.ee.ff"}));
  assert.equal(unauthorized.status, 404);
  assert.equal(signCount, 0);
  const owner = await handler(browser("asset?jobId=" + jobId + "&kind=original"));
  assert.equal(owner.status, 200);
  assert.equal(signCount, 1);
  assert.match((await owner.json()).url, /^https:\/\/oogttovmbltsdoysfqun\.supabase\.co\/storage\/v1\/object\/sign\//);
});

test("malformed remote signed URL and non-owner signed path are never returned", async () => {
  for (const signedURL of [
    "https://other.invalid/storage/v1/object/sign/aimw-workspace-preview/" + jobId + "/input.mp3?token=dummy",
    "/object/sign/aimw-workspace-preview/" + userB + "/input.mp3?token=dummy",
  ]) {
    const handler = makeHandler(config, mockFetch((path) => {
      if (path.endsWith("_allowed")) return true;
      if (path.endsWith("_status")) return job;
      return {signedURL};
    }));
    const r = await handler(browser("asset?jobId=" + jobId + "&kind=original"));
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), {error: "unavailable"});
  }
});

test("signed browser user missing from allowlist receives no lease, asset or queue operations", async () => {
  const handler = makeHandler(config, mockFetch((path) => {
    assert.ok(path.endsWith("_allowed"));
    return false;
  }));
  const r = await handler(browser("submit", {body: {jobId, mode: "quick"}}));
  assert.equal(r.status, 403);
  assert.deepEqual(await r.json(), {error: "denied"});
});

test("worker's capability cannot originate in browser and job writes use exact lease", async () => {
  const handler = makeHandler(config, mockFetch((path, body) => {
    if (path.endsWith("_lease")) {
      assert.deepEqual(body, {p_id: jobId, p_lease: leaseId});
      return job;
    }
    if (path.endsWith("_finish")) {
      assert.deepEqual(body, {
        p_id: jobId,p_lease: leaseId,p_failed: false,
        p_analysis: {durationSeconds: 8, bpm: 120, key: "C major", timeSignature: null, chords: []},
      });
      return {...job, status: "succeeded"};
    }
    assert.match(path, new RegExp(jobId + "/" + leaseId + "/(vocals|drums|bass|other)\\.mp3$"));
    return {url: path.replace("/storage/v1", "") + "?token=TEST-ONLY"};
  }));
  const browserWorker = await handler(browser("claim", {body: {}, auth: "Bearer " + workerToken}));
  assert.equal(browserWorker.status, 403);
  const invalid = await handler(localWorker("claim", {}, "a".repeat(64)));
  assert.equal(invalid.status, 401);
  const upload = await handler(localWorker("upload-stems", {jobId,leaseId}));
  assert.equal(upload.status, 200);
  const {uploads} = await upload.json();
  assert.deepEqual(Object.keys(uploads), ["vocals","drums","bass","other"]);
  assert.ok(Object.values(uploads).every(({uploadUrl}) => uploadUrl.startsWith(testOrigin + "/storage/v1/")));
  const finish = await handler(localWorker("finish", {
    jobId,leaseId,analysis: {durationSeconds: 8, bpm: 120, key: "C major", timeSignature: null, extra: "discarded"},
  }));
  assert.equal(finish.status, 200);
  assert.deepEqual(await finish.json(), {jobId,status: "succeeded"});
});

test("strict catalog rejects an unverified Spotify link before queueing, and only accepts the reviewed URL", async () => {
  const calls = [];
  const handler = makeHandler({...config, catalogOrigin:webOrigin}, mockFetch((path, body) => {
    calls.push(path);
    if (path.endsWith("_allowed")) return true;
    if (path.endsWith("_prepare_catalog")) {
      assert.deepEqual(body, {p_owner:userA});
      return {...job, original_suffix:".wav", status:"queued", source_key:"audius-gJx2lqp"};
    }
    assert.fail("Unexpected backend call: " + path);
  }));
  const r = await handler(browser("catalog", {body:{url:"https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77"}}));
  assert.equal(r.status,422);
  assert.deepEqual(await r.json(),{error:"exact_version_unverified"});
  assert.equal(calls.filter(v=>v.endsWith("_prepare_catalog")).length,0);
  const allow = await handler(browser("catalog", {body:{url:"https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm"}}));
  assert.equal(allow.status,200);
  assert.deepEqual(await allow.json(),{jobId,status:"queued"});
});

test("catalog claim grants only a lease and original upload; completion requires the dedicated worker RPC", async () => {
  const catalogJob = {...job, original_suffix:".wav", uploaded_at:null, source_key:"audius-gJx2lqp"};
  const handler = makeHandler(config, mockFetch((path, body) => {
    if (path.endsWith("_claim")) return catalogJob;
    if (path.endsWith("_catalog_uploaded")) {
      assert.deepEqual(body, {p_id:jobId,p_lease:leaseId});
      return {...catalogJob, uploaded_at:"2026-01-01"};
    }
    assert.equal(path, "/storage/v1/object/upload/sign/aimw-workspace-preview/"+jobId+"/input.wav");
    return {url:path.replace("/storage/v1","")+"?token=TEST-ONLY"};
  }));
  const claim = await handler(localWorker("claim", {}));
  assert.equal(claim.status,200);
  const payload = await claim.json();
  assert.equal(payload.sourceKey,"audius-gJx2lqp");
  assert.equal(payload.inputUrl,undefined);
  assert.match(payload.originalUploadUrl,/\/input\.wav\?token=/);
  const done = await handler(localWorker("source-ready", {jobId,leaseId}));
  assert.equal(done.status,200);
});

test("optional-stem import blocks unverified masters before job reservation", async () => {
  const calls = [];
  const handler = makeHandler({...config, splitOrigin:webOrigin}, mockFetch(path => {
    calls.push(path);
    assert.ok(path.endsWith("_allowed"));
    return true;
  }));
  for (const id of ["1o4Pf2GIMDCD7ifIM2yI77", "1ku1Igf3nHvGkYmROV0rfH"]) {
    const response = await handler(browser("catalog-import", {
      body: {url: "https://open.spotify.com/track/" + id},
    }));
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {error: "exact_version_unverified"});
  }
  assert.ok(calls.every(path => path.endsWith("_allowed")));
});

test("running catalog exposes the verified original only to its owner", async () => {
  let uploaded = false;
  let grants = 0;
  const handler = makeHandler({...config, splitOrigin:webOrigin}, mockFetch((path, body) => {
    if (path.endsWith("_allowed")) return true;
    if (path.endsWith("_split_state")) {
      assert.equal(body.p_id, jobId);
      if (body.p_owner !== userA) return {error:"not_found"};
      return {...job, mode:"quick", original_suffix:".wav", status:"running",
        uploaded_at:uploaded ? "2026-01-01" : null, visible_stems:[], cached_assets:{}, selection_status:null};
    }
    assert.equal(path, "/storage/v1/object/sign/aimw-workspace-preview/"+jobId+"/input.wav");
    grants++;
    return {signedURL:path.replace("/storage/v1","")+"?token=TEST-ONLY"};
  }));
  const route = "split-status?jobId="+jobId;
  const before = await handler(browser(route));
  assert.equal(before.status,200);
  assert.equal((await before.json()).originalUrl,undefined);
  assert.equal(grants,0);

  uploaded = true;
  const after = await handler(browser(route));
  assert.equal(after.status,200);
  const state = await after.json();
  assert.equal(state.status,"running");
  assert.equal(state.analysis,null);
  assert.deepEqual(state.selected,[]);
  assert.deepEqual(state.stems,{});
  assert.match(state.originalUrl,/\/input[.]wav\?token=/);
  assert.equal(grants,1);

  const other = await handler(browser(route,{auth:"Bearer xx.yy.zz"}));
  assert.equal(other.status,404);
  assert.deepEqual(await other.json(),{error:"not_found"});
  assert.equal(grants,1);
});

test("the replacement origin is exact and the old protected split remains available", async () => {
  const next = "https://ai-music-workstation-preview-probe-review123-aimusicworkstation.vercel.app";
  const sibling = next.replace("review123", "unapproved");
  const handler = makeHandler({...config, splitOrigin:webOrigin, nextSplitOrigin:next}, mockFetch((path, body) => {
    if (path.endsWith("_allowed")) return true;
    if (path.endsWith("_prepare_split")) {
      assert.deepEqual(body, {p_owner:userA});
      return {...job,status:"queued"};
    }
    assert.fail("Unexpected backend call");
  }));
  const body = {url:"https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm"};
  for (const origin of [webOrigin,next]) {
    const response = await handler(browser("catalog-import",{origin,body}));
    assert.equal(response.status,200);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"),origin);
  }
  for (const origin of [sibling,"https://ai-music-workstation.vercel.app"]) {
    assert.equal((await handler(browser("catalog-import",{origin,body}))).status,403);
  }
  const invalid = makeHandler({...config, splitOrigin:webOrigin, nextSplitOrigin:"https://example.vercel.app"},
    () => assert.fail("Invalid replacement must be denied before backend"));
  assert.equal((await invalid(browser("catalog-import",{origin:"https://example.vercel.app",body}))).status,403);
});

test("diminished chord metadata survives exact UTF-8-independent validation", async () => {
  const analysis = {durationSeconds:8,bpm:120,key:"C major",timeSignature:null,
    chords:[{time:0,chord:"C\u00b0"},{time:2,chord:"D\u00f8"}]};
  const handler = makeHandler(config,mockFetch((path, body) => {
    assert.ok(path.endsWith("_finish"));
    assert.deepEqual(body.p_analysis,analysis);
    return {...job,status:"succeeded"};
  }));
  assert.equal((await handler(localWorker("finish",{jobId,leaseId,analysis}))).status,200);
});

test("private library uses the verified account, rejects foreign origin and does not expose media grants", async () => {
  const calls = [];
  const handler = makeHandler(config, mockFetch((path, body) => {
    if (path.endsWith("_allowed")) return true;
    if (path.endsWith("_library")) {
      calls.push(body);
      return body.p_action === "list" ? [] : {job_id: jobId, revision: 1};
    }
    assert.fail("Unexpected backend call");
  }));
  const denied = await handler(browser("library-list", {origin: "https://unrelated.vercel.app"}));
  assert.equal(denied.status,403);
  const read = await handler(browser("library-list"));
  assert.deepEqual(await read.json(),[]);
  const write = await handler(browser("library-patch", {body:{jobId,ownerId:userB,data:{revision:1,title:"Synthetic"}}}));
  assert.equal(write.status,200);
  assert.equal(calls[1].p_owner,userA);
  assert.equal(calls[1].p_action,"patch");
  assert.equal(calls[1].p_id,jobId);
});
