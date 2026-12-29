"""Isolated optional-stem smoke. Uses only the two approved Preview fixtures."""

import argparse
import hashlib
import json
import os
import re
import ssl
import time
from urllib.parse import urlsplit

import httpx
from e2e_catalog import API, EDGE, SAMPLE, DENIED, SHA256, BYTES

# The live verifier must remain confined to the isolated, explicitly approved
# two-account fixture. It never needs a service-role key or account reset.
PREVIEW_HOST = re.compile(r"ai-music-workstation-preview-probe-[a-z0-9-]+-aimusicworkstation[.]vercel[.]app")
UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
BUCKET_PATH = "/storage/v1/object/sign/aimw-workspace-preview/"


def unsigned_private_object(url, job, stem=None):
    """Validate a grant before using it, and derive its direct private route."""
    assert re.fullmatch(UUID, job)
    value = urlsplit(url)
    assert value.scheme == "https" and value.netloc == urlsplit(API).netloc
    assert not value.fragment and re.fullmatch(r"token=[a-zA-Z0-9_.-]+", value.query)
    path = (job + "/input[.]wav" if stem is None else UUID + "/" + UUID + "/" + re.escape(stem) + "[.]mp3")
    assert re.fullmatch(re.escape(BUCKET_PATH) + path, value.path)
    return API + value.path.replace("/object/sign/", "/object/authenticated/", 1)


def run(require_fresh=False):
    origin = os.environ["AIMW_WORKSPACE_TEST_WEB"]
    parsed = urlsplit(origin)
    assert parsed.scheme == "https" and PREVIEW_HOST.fullmatch(parsed.netloc)
    assert origin == "https://" + parsed.netloc
    key = os.environ["AIMW_WORKSPACE_PUBLISHABLE"]
    accounts = json.loads(os.environ["AIMW_WORKSPACE_TEST_ACCOUNTS"])
    assert key.startswith("sb_publishable_")
    assert len(accounts) == 2 and accounts[0]["email"] != accounts[1]["email"]
    assert all(
        a["email"].startswith("aimw-preview-") and a["email"].endswith("@example.com")
        for a in accounts
    )
    with httpx.Client(
        timeout=20,
        verify=ssl.create_default_context(),
        trust_env=False,
        follow_redirects=False,
    ) as c:
        grants = []
        identities = []
        for account in accounts:
            got = c.post(
                API + "/auth/v1/token?grant_type=password",
                headers={"apikey": key},
                json=account,
            )
            assert got.status_code == 200, ("sign-in", got.status_code)
            identity = got.json()
            identities.append(identity["user"]["id"])
            grants.append(
                {
                    "Origin": origin,
                    "Authorization": "Bearer " + identity["access_token"],
                }
            )
        assert len(set(identities)) == 2
        a, b = grants

        def post(route, data, headers=a):
            return c.post(EDGE + route, json=data, headers=headers)

        def state(headers=a):
            return c.get(EDGE + "split-status", headers=headers, params={"jobId": job})

        def poll(done, seconds=250, check_selection=True, observe=None):
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                rr = state()
                assert rr.status_code == 200, ("status", rr.status_code)
                state_data = rr.json()
                assert state_data["status"] != "failed", ("import failed",)
                if observe is not None:
                    observe(state_data)
                if done(state_data):
                    return state_data
                if check_selection:
                    assert state_data.get("selectionStatus") != "failed", ("separation failed",)
                time.sleep(2)
            raise TimeoutError("Preview worker did not finish")

        def check_private(url, stem=None):
            direct = unsigned_private_object(url, job, stem)
            denied = c.get(direct, headers={**b, "apikey": key, "Range": "bytes=0-2047"})
            assert denied.status_code in (400, 401, 403, 404), ("other account direct object", denied.status_code)
            part = c.get(url, headers={"Range": "bytes=0-2047", "Origin": origin})
            assert part.status_code == 206 and len(part.content) == 2048, ("range", stem)
            assert part.headers["content-range"].startswith("bytes 0-2047/")

        def select(names, expected_pending=None):
            start = time.monotonic()
            out = post("select-stems", {"jobId": job, "stems": names})
            assert out.status_code == 200, (
                "select",
                out.status_code,
                out.json().get("error"),
            )
            queued = out.json()["pending"]
            assert type(queued) is bool
            if expected_pending is not None:
                assert queued is expected_pending, ("pending", names)
            r = poll(
                lambda s: (
                    set(s["selected"]) == set(names) and set(s["stems"]) == set(names)
                )
            )
            assert r["originalUrl"] and r["analysis"] == basic
            assert state(b).status_code == 404
            for k, url in r["stems"].items():
                check_private(url, k)
            print(
                json.dumps(
                    {
                        "selected": names,
                        "queued": queued,
                        "seconds": round(time.monotonic() - start, 1),
                    }
                ),
                flush=True,
            )
            return queued

        for rejected in (DENIED, "https://open.spotify.com/track/1ku1Igf3nHvGkYmROV0rfH"):
            bad = post("catalog-import", {"url": rejected})
            assert bad.status_code == 422 and bad.json() == {"error": "exact_version_unverified"}
        denied_origin = post(
            "catalog-import", {"url": SAMPLE}, {**a, "Origin": "https://example.com"}
        )
        assert denied_origin.status_code == 403
        start = time.monotonic()
        result = post("catalog-import", {"url": SAMPLE})
        assert result.status_code == 200, (
            "import",
            result.status_code,
            result.json().get("error"),
        )
        job = result.json()["jobId"]
        assert re.fullmatch(UUID, job)
        first_original = None

        def observe_original(state_data):
            nonlocal first_original
            if first_original is None and state_data.get("originalUrl"):
                available = round(time.monotonic() - start, 1)
                check_private(state_data["originalUrl"])
                assert state(b).status_code == 404
                first_original = {"first_original_seconds": available,
                                  "original_before_analysis": state_data["status"] != "succeeded"}

        first = poll(lambda s: s["status"] == "succeeded", check_selection=False, observe=observe_original)
        assert first_original is not None
        basic = first["analysis"]
        if require_fresh:
            assert first["stems"] == {} and first["selected"] == [] and first["selectionStatus"] is None
        else:
            # An earlier test may already have cached tracks. Keep its objects
            # and select the original again once any active child finishes.
            first = poll(lambda s: s.get("selectionStatus") not in ("queued", "running"), check_selection=False)
            select([], False)
        assert state(b).status_code == 404
        check_private(first["originalUrl"])
        wav = c.get(first["originalUrl"])
        assert (
            wav.status_code == 200
            and len(wav.content) == BYTES
            and hashlib.sha256(wav.content).hexdigest() == SHA256
        )
        assert state(b).status_code == 404
        assert (
            post("select-stems", {"jobId": job, "stems": ["vocals"]}, b).status_code
            == 404
        )
        for invalid in (["vocals", "vocals"], ["guitar"]):
            assert (
                post("select-stems", {"jobId": job, "stems": invalid}).status_code
                == 400
            )
        print(
            json.dumps(
                {
                    "original_verified_without_stems": True,
                    **first_original,
                    "seconds": round(time.monotonic() - start, 1),
                }
            ),
            flush=True,
        )
        vocals_queued = select(["vocals"], True if require_fresh else None)
        bass_queued = select(["vocals", "bass"], True if require_fresh else None)
        select(["bass"], False)
        select([], False)
        select(["vocals"], False)
        assert state(b).status_code == 404
        print(json.dumps({"new_separation_jobs": int(vocals_queued) + int(bass_queued),
                          "cache_reuse": True, "fresh_required": require_fresh}), flush=True)
        print(
            "PASS: optional selection, private ranges, add/remove, cached reuse and cross-account denial",
            flush=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require-fresh", action="store_true", help="Require two new separation jobs on the approved fresh fixture.")
    args = parser.parse_args()
    try:
        run(args.require_fresh)
    except httpx.RequestError as exc:
        # A transport exception may contain a private signed URL.
        raise SystemExit("Preview transport failed: " + type(exc).__name__) from None
