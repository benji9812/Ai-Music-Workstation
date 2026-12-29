"""Audit declared Python pins and the selected installed dependency graph.

Uses the version-specific PyPI advisory feed with verified HTTPS, without
installing, upgrading, or importing the audited application packages.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import importlib.metadata as metadata
import json
import ssl
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from packaging.markers import default_environment
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name
from packaging.version import Version


TOOLING = {"pip", "setuptools", "wheel"}


def requirements(path):
    for line in path.read_text(encoding="utf-8").splitlines():
        value = line.split("#", 1)[0].strip()
        if value and not value.startswith("-"):
            yield Requirement(value)


def pins(root):
    result = {}
    for path in sorted(root.glob("requirements*.txt")):
        for requirement in requirements(path):
            exact = list(requirement.specifier)
            if len(exact) != 1 or exact[0].operator != "==" or "*" in exact[0].version:
                raise ValueError(f"Unpinned package in {path.name}: {requirement.name}")
            name = canonicalize_name(requirement.name)
            version = Version(exact[0].version).public
            if name in result and result[name] != version:
                raise ValueError(f"Conflicting pins for {name}")
            result[name] = version
    return result


def dependency_graph(roots, installed, environment=None):
    """Walk installed distribution metadata, honoring platform/extra markers."""
    environment = environment or default_environment()
    graph, visited, missing = set(), set(), set()
    pending = list(roots)
    while pending:
        requirement = pending.pop()
        name = canonicalize_name(requirement.name)
        extras = tuple(sorted(requirement.extras))
        if (name, extras) in visited:
            continue
        visited.add((name, extras))
        graph.add(name)
        distribution = installed.get(name)
        if distribution is None:
            missing.add(name)
            continue
        for line in distribution.requires or ():
            child = Requirement(line)
            if child.marker and not any(
                child.marker.evaluate({**environment, "extra": extra})
                for extra in ("", *extras)
            ):
                continue
            pending.append(child)
    return graph, missing


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def advisories(name, version):
    """Return records only when the exact public version was verified."""
    url = f"https://pypi.org/pypi/{name}/{version}/json"
    try:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=ssl.create_default_context()),
            NoRedirect(),
        )
        with opener.open(url, timeout=20) as response:
            payload = json.load(response)
        info = payload["info"]
        if canonicalize_name(info["name"]) != name or Version(info["version"]).public != version:
            raise ValueError("Unexpected package metadata.")
        records = [
            {"id": row["id"], "aliases": row.get("aliases", []),
             "fixed_in": row.get("fixed_in", []), "link": row.get("link")}
            for row in payload["vulnerabilities"]
            if not row.get("withdrawn")
        ]
        return {"name": name, "version": version, "advisories": records}
    except Exception as exc:
        # Never mistake an unavailable index or incomplete response for a pass.
        return {"name": name, "version": version, "error": type(exc).__name__}


def inspect(root, profile, locks_only=False, site_packages=None):
    locked = pins(root)
    distributions = metadata.distributions(path=[str(site_packages)]) if site_packages else metadata.distributions()
    installed = {} if locks_only else {
        canonicalize_name(d.metadata["Name"]): d for d in distributions
    }
    selected = set()
    missing = set()
    groups = {}
    if not locks_only:
        for label, file in [
            ("runtime", "requirements.txt"), ("development", "requirements-dev.txt"),
            ("providers", "requirements-providers.txt"), ("structure", "requirements-structure.txt"),
        ]:
            group, _ = dependency_graph(requirements(root / file), installed)
            groups[label] = group
        wanted = ["providers"] if profile == "providers" else ["runtime", "development"]
        for label in wanted:
            selected.update(groups[label])
            missing.update(name for name in groups[label] if name not in installed)

    def scope(name):
        for label in ("runtime", "development", "providers", "structure"):
            if name in groups.get(label, ()):
                return label
        if name in TOOLING:
            return "tooling"
        return "unexpected-installed" if name in installed else "constraint-only"

    versions = sorted(set(locked.items()) | {
        (name, Version(distribution.version).public)
        for name, distribution in installed.items()
    })
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda pair: advisories(*pair), versions))
    for row in results:
        name = row["name"]
        row.update(scope=scope(name), pinned=locked.get(name),
                   installed=installed[name].version if name in installed else None)

    mismatches = {
        name: {"declared": version, "installed": installed[name].version}
        for name, version in locked.items()
        if name in installed and Version(installed[name].version).public != version
    }
    unpinned = sorted(set(installed) - set(locked))
    unexpected = sorted(set(installed) - selected - TOOLING)
    report = {
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "source": "https://pypi.org/pypi/<package>/<public-version>/json",
        "profile": "locks-only" if locks_only else profile,
        "missing": sorted(missing), "mismatches": mismatches,
        "unpinned_installed": unpinned, "unexpected_installed": unexpected,
        "results": results,
    }
    return report


def status(report):
    if (report["missing"] or report["mismatches"] or report["unpinned_installed"]
            or report["unexpected_installed"] or any("error" in row for row in report["results"])):
        return 2
    return int(any(row.get("advisories") for row in report["results"]))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2] / "PythonEngine")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--profile", choices=["runtime-dev", "providers"], default="runtime-dev")
    parser.add_argument("--locks-only", action="store_true")
    parser.add_argument("--site-packages", type=Path,
                        help="Audit a separate environment with the same Python/platform using only its package metadata.")
    args = parser.parse_args()
    report = inspect(args.root, args.profile, args.locks_only, args.site_packages)
    args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    affected = [row for row in report["results"] if row.get("advisories")]
    print(f"Checked {len(report['results'])} package versions; affected {len(affected)}.")
    for row in affected:
        print(row["scope"], row["name"], row["version"], ",".join(a["id"] for a in row["advisories"]))
    for row in report["results"]:
        if "error" in row:
            print("UNVERIFIED", row["name"], row["version"], row["error"])
    for field in ("missing", "mismatches", "unpinned_installed", "unexpected_installed"):
        if report[field]:
            print(field, report[field])
    return status(report)


if __name__ == "__main__":
    raise SystemExit(main())
