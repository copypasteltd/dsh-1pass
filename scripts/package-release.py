"""Build a portable Windows ZIP exclusively from the verified npm archive and tracked launchers."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import tarfile
import zipfile

root = Path(__file__).resolve().parents[1]
version = json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
args = argparse.ArgumentParser(description=__doc__)
args.add_argument("tag")
args.add_argument("--output", type=Path, help="Clean directory containing the packed TGZ")
options = args.parse_args()
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) or options.tag != "v" + version:
    raise SystemExit("Expected the exact stable tag matching package.json")

out = options.output or root / "release-artifacts" / ("v" + version)
if (out / "check").exists():
    raise SystemExit("Choose a fresh release directory; check/ already exists")
tgz = out / f"dsh-vault-{version}.tgz"
folder = f"1pass-local-{version}"
windows = out / f"{folder}-windows.zip"
members = {}
with tarfile.open(tgz, "r:gz") as package:
    for item in package.getmembers():
        path = PurePosixPath(item.name)
        if not item.isfile() or path.is_absolute() or ".." in path.parts or "\\" in item.name or item.name != str(path):
            raise SystemExit(f"Invalid archive entry: {item.name}")
        if not item.name.startswith("package/") or item.name in members:
            raise SystemExit(f"Unexpected or duplicate: {item.name}")
        name = item.name[8:]
        if not (name in {"package.json", "cordis.patch.yml", "README.md", "README-zh.md", "LICENSE", "NOTICE",
                         "skills/1pass/SKILL.md", "vendor/config-manager/LICENSE", "vendor/config-manager/source-manifest.json"}
                or re.fullmatch(r"docs/[a-z0-9.-]+\.md", name)
                or re.fullmatch(r"lib/(?:cloud-sync/(?:transports/)?)?[a-z0-9-]+\.js", name)):
            raise SystemExit(f"Unexpected distribution file: {name}")
        members[item.name] = package.extractfile(item).read()

required = ["package.json", "LICENSE", "NOTICE", "cordis.patch.yml", "lib/index.js", "lib/client.js",
            "lib/cli.js", "lib/local-api.js", "lib/local-api-read.js", "lib/local-api-client.js",
            "lib/local-api-session.js", "lib/local-api-duration.js", "docs/local-api.md", "skills/1pass/SKILL.md", "vendor/config-manager/LICENSE"]
if any("package/" + name not in members for name in required):
    raise SystemExit("Missing runtime, license or skill")
manifest = json.loads(members["package/package.json"])
if manifest["version"] != version or manifest["name"] != "dsh-vault":
    raise SystemExit("Incorrect npm archive identity")
for name in ("Start-1pass.cmd", "1pass-local.cmd", "Quickstart.txt"):
    text = (root / "scripts" / name).read_text(encoding="utf-8-sig")
    members[name] = text.replace("\n", "\r\n").encode("utf-8-sig" if name.endswith(".txt") else "ascii")

with zipfile.ZipFile(windows, "x", compression=zipfile.ZIP_DEFLATED) as archive:
    for name, data in sorted(members.items()):
        if re.search(rb"(?i)(?:[A-Z]:[\\/](?:users|dev)[\\/]|/home/runner/|/Users/[^/\s]+/)", data):
            raise SystemExit(f"Machine-specific path: {name}")
        info = zipfile.ZipInfo(f"{folder}/{name}", date_time=(2020, 1, 1, 0, 0, 0))
        archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
with zipfile.ZipFile(windows) as archive:
    if archive.testzip() or any(archive.read(f"{folder}/{n}") != d for n, d in members.items()):
        raise SystemExit("ZIP verification failed")
    archive.extractall(out / "check")
with (out / "release.sha256.txt").open("x", encoding="ascii", newline="\n") as sums:
    for file in [tgz, windows]:
        print(hashlib.sha256(file.read_bytes()).hexdigest(), "", file.name, file=sums)
print(f"Verified {len(members)} Windows package files; checksums ready for {version}")
