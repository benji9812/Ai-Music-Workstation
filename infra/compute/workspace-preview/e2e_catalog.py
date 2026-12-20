"""Run the same two requests as the protected React link UI, with approved test logins only."""

import hashlib
import json
import os
import ssl
import time
from urllib.parse import urlsplit

import httpx

API = "https://oogttovmbltsdoysfqun.supabase.co"
EDGE = API + "/functions/v1/workspace-preview/"
SAMPLE = "https://audius.co/Enlia/enlia-free-royalty-free-vocal-sample-37-cmin-120bpm"
DENIED = "https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77"
SHA256 = "c9f1a77f334f233cf83abbf3ab8b0bcaa34b9b8f0e2097495945e4b7f341b951"
BYTES = 9671866
FOUR = {"bass", "drums", "other", "vocals"}


def run():
    origin = os.environ["AIMW_WORKSPACE_TEST_WEB"]
    first = urlsplit(origin)
    assert first.scheme == "https" and first.hostname.startswith(
        "ai-music-workstation-preview-probe-"
    )
    assert (
        first.hostname.endswith("-aimusicworkstation.vercel.app")
        and origin == "https://" + first.hostname
    )
    key = os.environ["AIMW_WORKSPACE_PUBLISHABLE"]
    accounts = json.loads(os.environ["AIMW_WORKSPACE_TEST_ACCOUNTS"])
    assert key.startswith("sb_publishable_") and len(accounts) == 2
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
        identities = []
        signed = []
        for account in accounts:
            got = c.post(
                API + "/auth/v1/token?grant_type=password",
                headers={"apikey": key},
                json=account,
            )
            assert got.status_code == 200, ("sign_in", got.status_code)
            grant = got.json()
            identities.append(grant["user"]["id"])
            signed.append(
                {"Authorization": "Bearer " + grant["access_token"], "Origin": origin}
            )
        assert len(set(identities)) == 2
        a, b = signed
        pre = c.options(
            EDGE + "catalog",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization, content-type",
            },
        )
        assert (
            pre.status_code == 204
            and pre.headers.get("access-control-allow-origin") == origin
        )
        denial = c.post(EDGE + "catalog", headers=a, json={"url": DENIED})
        assert denial.status_code == 422 and denial.json() == {
            "error": "exact_version_unverified"
        }
        print(
            "PASS: unsupported Spotify link rejected without a job, audio URL or replacement.",
            flush=True,
        )
        wrong_origin = c.post(
            EDGE + "catalog",
            headers={**a, "Origin": "https://example.com"},
            json={"url": SAMPLE},
        )
        assert wrong_origin.status_code == 403
        queued = c.post(EDGE + "catalog", headers=a, json={"url": SAMPLE})
        assert queued.status_code == 200, (
            "queue",
            queued.status_code,
            queued.json().get("error"),
        )
        j = queued.json()["jobId"]
        dup = c.post(EDGE + "catalog", headers=a, json={"url": SAMPLE})
        assert dup.status_code == 200 and dup.json()["jobId"] == j

        def status(headers):
            return c.get(EDGE + "status", params={"jobId": j}, headers=headers)

        assert status(b).status_code == 404
        print(
            "PASS: approved Audius URL queued and repeated input returned the same private job.",
            flush=True,
        )
        deadline = time.monotonic() + 360
        while time.monotonic() < deadline:
            got = status(a)
            assert got.status_code == 200, ("status", got.status_code)
            payload = got.json()
            assert payload["status"] != "failed", ("worker", payload["status"])
            if payload["status"] == "succeeded":
                break
            time.sleep(3)
        else:
            raise TimeoutError("The isolated worker did not finish in time.")
        assert set(payload["stems"]) == FOUR
        source = payload["originalUrl"]
        rights_origin = urlsplit(source)
        assert (
            rights_origin.netloc == "oogttovmbltsdoysfqun.supabase.co"
            and rights_origin.scheme == "https"
        )
        assert (
            rights_origin.path
            == f"/storage/v1/object/sign/aimw-workspace-preview/{j}/input.wav"
        )
        with c.stream("GET", source, headers={"Origin": origin}) as response:
            assert response.status_code == 200
            digest = hashlib.sha256()
            count = 0
            for piece in response.iter_bytes(65536):
                count += len(piece)
                assert count <= BYTES
                digest.update(piece)
        assert count == BYTES and digest.hexdigest() == SHA256
        for kind, url in payload["stems"].items():
            path = urlsplit(url)
            assert (
                path.netloc == "oogttovmbltsdoysfqun.supabase.co"
                and path.scheme == "https"
            )
            assert path.path.startswith(
                f"/storage/v1/object/sign/aimw-workspace-preview/{j}/"
            ) and path.path.endswith(f"/{kind}.mp3")
            part = c.get(url, headers={"Range": "bytes=0-2047", "Origin": origin})
            assert part.status_code == 206 and len(part.content) == 2048
        forbidden = status(b)
        assert forbidden.status_code == 404 and "Url" not in forbidden.text
        print(
            json.dumps(
                {
                    "approved": "Audius CC BY fixture",
                    "original_exact_bytes": count,
                    "analysis_seconds": payload["analysis"]["durationSeconds"],
                    "four_private_mp3_ranges": 4,
                    "unverified_link": 422,
                    "other_account": 404,
                }
            ),
            flush=True,
        )


if __name__ == "__main__":
    run()
