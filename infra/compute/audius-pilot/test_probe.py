import hashlib
from pathlib import Path
import tempfile
import unittest

import httpx

from probe import (
    API,
    CREATOR,
    FIXTURE_URL,
    ID,
    PERMALINK,
    destination,
    verified_fixture,
    verify_original,
)


class AudiusPilotTest(unittest.TestCase):
    def fixture(self, **overrides):
        return {
            "id": ID,
            "user": {"handle": CREATOR},
            "permalink": PERMALINK,
            "license": "Attribution CC BY",
            "is_downloadable": True,
            "is_download_gated": False,
            "download_conditions": None,
            **overrides,
        }

    def client(self, data):
        def handler(request):
            if request.url.path == "/v1/resolve":
                return httpx.Response(302, headers={"Location": f"/v1/tracks/{ID}"})
            if request.url.path == f"/v1/tracks/{ID}":
                return httpx.Response(200, json={"data": data})
            raise AssertionError("Unexpected provider call")

        return httpx.Client(
            transport=httpx.MockTransport(handler), follow_redirects=False
        )

    def test_byte_verification_rejects_same_length_replacement_and_missing_pin(self):
        original = b"original audio from verified fixture"
        altered = bytearray(original)
        altered[0] ^= 1
        approved = hashlib.sha256(original).hexdigest()
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "fixture.wav"
            path.write_bytes(original)
            verify_original(path, len(original), approved)
            with self.assertRaisesRegex(ValueError, "No approved file reference"):
                verify_original(path, len(original), "")
            path.write_bytes(altered)
            with self.assertRaisesRegex(ValueError, "does not match"):
                verify_original(path, len(original), approved)
            path.write_bytes(original[:-1])
            with self.assertRaisesRegex(ValueError, "does not match"):
                verify_original(path, len(original), approved)

    def test_exact_resolve_and_open_fixture(self):
        with self.client(self.fixture()) as client:
            self.assertEqual(verified_fixture(client, FIXTURE_URL)["id"], ID)

    def test_wrong_version_or_changed_license_is_not_imported(self):
        for changed in (
            {"id": "different"},
            {"user": {"handle": "different"}},
            {"license": "Attribution NoDerivs CC BY-ND"},
            {"is_downloadable": False},
            {"is_download_gated": True},
            {"download_conditions": {"follow_user_id": 1}},
        ):
            with (
                self.subTest(changed=changed),
                self.client(self.fixture(**changed)) as client,
            ):
                with self.assertRaises(ValueError):
                    verified_fixture(client, FIXTURE_URL)

    def test_redirect_cannot_change_exact_identity_or_leave_trusted_transport(self):
        for target in (
            "http://api.audius.co/v1/tracks/" + ID,
            "https://api.audius.co.evil.example/v1/tracks/" + ID,
            "https://api.audius.co/v1/tracks/different",
            "https://api.audius.co@evil.example/v1/tracks/" + ID,
        ):
            with self.subTest(target=target), self.assertRaises(ValueError):
                destination(API + "/v1/resolve", target, resolving=True)

    def test_unmapped_spotify_link_has_no_provider_requests(self):
        def forbidden(_request):
            raise AssertionError("unexpected network call")

        with httpx.Client(transport=httpx.MockTransport(forbidden)) as client:
            with self.assertRaises(ValueError):
                verified_fixture(
                    client, "https://open.spotify.com/track/1o4Pf2GIMDCD7ifIM2yI77"
                )


if __name__ == "__main__":
    unittest.main()
