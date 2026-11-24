"""Adds version OLDER of an app to a TrueNAS catalog clone, as a copy of NEWEST.

    python3 - ROOT TRAIN APP NEWEST OLDER < older-app-version.py

Run as root on the system by older-app-version.ts, over ssh, after
catalog.sync. The middleware lists an app's versions from its
app_versions.json alone, read on every call, and takes a version's number
from app.yaml in its directory, so both get OLDER. It recomputes "location",
which is left as it is. The next catalog.sync puts app_versions.json back.
Exits non-zero, saying why, where the catalog is not laid out that way.
"""

import json
import shutil
import sys
from pathlib import Path


def fail(message):
    sys.exit(f"older-app-version: {message}")


def main(root, train, app, newest, older):
    app_dir = Path(root) / "trains" / train / app
    source, target = app_dir / newest, app_dir / older
    versions_file = app_dir / "app_versions.json"
    if not source.is_dir():
        fail(f"{source} is not a directory")
    versions = json.loads(versions_file.read_text())
    if newest not in versions:
        fail(f"{versions_file} lists no {newest}, only {sorted(versions)}")

    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(source, target, symlinks=True)
    app_yaml = target / "app.yaml"
    lines = app_yaml.read_text().splitlines(keepends=True)
    renumbered = [f"version: {older}\n" if line.rstrip("\n") == f"version: {newest}" else line for line in lines]
    if renumbered == lines:
        fail(f'{app_yaml} has no line "version: {newest}"')
    app_yaml.write_text("".join(renumbered))

    entry = json.loads(json.dumps(versions[newest]))
    entry["version"] = older
    for metadata in ("app_metadata", "chart_metadata"):
        if isinstance(entry.get(metadata), dict) and "version" in entry[metadata]:
            entry[metadata]["version"] = older
    human = entry.get("human_version")
    if isinstance(human, str) and human.endswith(f"_{newest}"):
        entry["human_version"] = f"{human[: -len(newest)]}{older}"
    versions[older] = entry
    versions_file.write_text(json.dumps(versions, indent=4))


if __name__ == "__main__":
    if len(sys.argv) != 6:
        fail("usage: python3 - ROOT TRAIN APP NEWEST OLDER")
    main(*sys.argv[1:])
