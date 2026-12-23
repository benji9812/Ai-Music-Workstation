"""Run Demucs using only reviewed, exact local checkpoint bytes.

The Demucs checkpoints contain Python objects. Authenticate the full
artifact before handing any bytes to PyTorch's deserializer.
"""

import hashlib
import os
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Checkpoint:
    filename: str
    size: int
    sha256: str


CHECKPOINTS = {
    # SHA-256 verified against the official Demucs HTTPS distribution.
    "htdemucs": Checkpoint(
        "955717e8-8726e21a.th",
        84141911,
        "8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4",
    ),
    "htdemucs_6s": Checkpoint(
        "5c90dfd2-34c22ccb.th",
        54996327,
        "34c22ccb381c6f9fdbf324f04e1e2fe21aaaf293f5ded163a162697ff9a02ddd",
    ),
}
UNVERIFIED_MODEL_EXIT = 42


class ModelVerificationError(RuntimeError):
    """Fixed diagnostic for missing or unverified checkpoints."""


def copy_verified_checkpoint(path: Path, expected: Checkpoint, target):
    """Copy, bound and hash the same bytes that will be deserialized."""
    if not path.is_file() or path.is_symlink():
        raise ModelVerificationError("Approved local checkpoint is unavailable.")
    digest = hashlib.sha256()
    size = 0
    try:
        with path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                size += len(chunk)
                if size > expected.size:
                    raise ModelVerificationError("Checkpoint verification failed.")
                digest.update(chunk)
                target.write(chunk)
    except OSError:
        raise ModelVerificationError("Approved local checkpoint is unavailable.") from None
    if size != expected.size or digest.hexdigest() != expected.sha256:
        raise ModelVerificationError("Checkpoint verification failed.")
    target.seek(0)


def get_model_from_args(args):
    # The API always selects one of these two names. Never honor an external
    # model path, remote repository or arbitrary signature.
    if args.name not in CHECKPOINTS or args.repo is not None or args.sig is not None:
        raise ModelVerificationError("Unsupported checkpoint selection.")
    import torch
    from demucs.apply import BagOfModels
    from demucs.states import load_model

    approved = CHECKPOINTS[args.name]
    configured = os.environ.get("AMW_DEMUCS_MODEL_DIR")
    directory = Path(configured) if configured else Path(torch.hub.get_dir()) / "checkpoints"
    # Private disposable file avoids holding an extra 84 MB in RAM and
    # prevents a modified cache path from being reopened after verification.
    with tempfile.TemporaryFile(mode="w+b") as trusted:
        copy_verified_checkpoint(directory / approved.filename, approved, trusted)
        # Demucs' official packages have a serialized model class and state.
        # This explicit loader is restricted to the two exact digests above.
        package = torch.load(trusted, map_location="cpu", weights_only=False)
    model = BagOfModels([load_model(package)])
    model.eval()
    return model


def main():
    from demucs import separate

    separate.get_model_from_args = get_model_from_args
    try:
        separate.main()
    except ModelVerificationError as exc:
        print(str(exc), file=sys.stderr)
        return UNVERIFIED_MODEL_EXIT
    return 0


if __name__ == "__main__":
    sys.exit(main())
