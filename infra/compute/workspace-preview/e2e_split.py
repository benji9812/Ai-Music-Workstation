"""Isolated optional-stem smoke. Uses only the two approved Preview fixtures."""

import hashlib
import json
import os
import ssl
import time

import httpx
from e2e_catalog import API, EDGE, SAMPLE, DENIED, SHA256, BYTES

origin = os.environ["AIMW_WORKSPACE_TEST_WEB"]
assert origin.startswith(
    "https://ai-music-workstation-preview-probe-"
) and origin.endswith("-aimusicworkstation.vercel.app")
key = os.environ["AIMW_WORKSPACE_PUBLISHABLE"]
accounts = json.loads(os.environ["AIMW_WORKSPACE_TEST_ACCOUNTS"])
assert len(accounts) == 2 and all(
    a["email"].startswith("aimw-preview-") and a["email"].endswith("@example.com")
    for a in accounts
)


def run():
    with httpx.Client(
        timeout=20,
        verify=ssl.create_default_context(),
        trust_env=False,
        follow_redirects=False,
    ) as c:
        grants = []
        for account in accounts:
            got = c.post(
                API + "/auth/v1/token?grant_type=password",
                headers={"apikey": key},
                json=account,
            )
            assert got.status_code == 200, ("sign-in", got.status_code)
            grants.append(
                {
                    "Origin": origin,
                    "Authorization": "Bearer " + got.json()["access_token"],
                }
            )
        a, b = grants

        def post(route, data, headers=a):
            return c.post(EDGE + route, json=data, headers=headers)

        def state(headers=a):
            return c.get(EDGE + "split-status", headers=headers, params={"jobId": job})

        def poll(done, seconds=250):
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                rr = state()
                assert rr.status_code == 200, ("status", rr.status_code)
                state_data = rr.json()
                assert state_data["status"] != "failed", ("import failed",)
                if done(state_data):
                    return state_data
                assert state_data.get("selectionStatus") != "failed", (
                    "separation failed",
                )
                time.sleep(2)
            raise TimeoutError("Preview worker did not finish")

        def select(names, expected_pending):
            start = time.monotonic()
            out = post("select-stems", {"jobId": job, "stems": names})
            assert out.status_code == 200, (
                "select",
                out.status_code,
                out.json().get("error"),
            )
            assert out.json()["pending"] is expected_pending, ("pending", names)
            r = poll(
                lambda s: (
                    set(s["selected"]) == set(names) and set(s["stems"]) == set(names)
                )
            )
            assert r["originalUrl"] and r["analysis"] == basic
            for k, url in r["stems"].items():
                assert (
                    url.startswith(
                        API + "/storage/v1/object/sign/aimw-workspace-preview/"
                    )
                    and ("/" + k + ".mp3?") in url
                )
                part = c.get(url, headers={"Range": "bytes=0-2047", "Origin": origin})
                assert part.status_code == 206 and len(part.content) == 2048, (
                    "range",
                    k,
                )
            print(
                json.dumps(
                    {
                        "selected": names,
                        "queued": expected_pending,
                        "seconds": round(time.monotonic() - start, 1),
                    }
                ),
                flush=True,
            )
            return r

        bad = post("catalog-import", {"url": DENIED})
        assert bad.status_code == 422 and bad.json() == {
            "error": "exact_version_unverified"
        }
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
        first = poll(lambda s: s["status"] == "succeeded")
        basic = first["analysis"]
        assert (
            first["stems"] == {}
            and first["selected"] == []
            and first["selectionStatus"] is None
        )
        assert first["originalUrl"].startswith(
            API + "/storage/v1/object/sign/aimw-workspace-preview/"
        )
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
                    "seconds": round(time.monotonic() - start, 1),
                }
            ),
            flush=True,
        )
        select(["vocals"], True)
        select(["vocals", "bass"], True)
        select(["bass"], False)
        select([], False)
        select(["vocals"], False)
        assert state(b).status_code == 404
        print(
            "PASS: optional selection, private ranges, add/remove, cached reuse and cross-account denial",
            flush=True,
        )


if __name__ == "__main__":
    run()
