"""Build the smoke caller's local release from one complete matrix."""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import shutil
import sys
import tarfile

source, output = map(Path, sys.argv[1:3])
revision = sys.argv[3]
targets = {
    "x86_64-unknown-linux-musl": "linux-x64",
    "aarch64-unknown-linux-musl": "linux-arm64",
    "x86_64-apple-darwin": "darwin-x64",
    "aarch64-apple-darwin": "darwin-arm64",
    "x86_64-pc-windows-msvc": "win32-x64",
}
version = "1.2.3"


def pack(file, manifest, executable, data):
    manifest.update(version=version, private=True)
    with tarfile.open(output / file, "w:gz") as pkg:
        for name, content, mode in [
            ("package.json", json.dumps(manifest).encode(), 0o644),
            ("bin/" + executable, data, 0o755),
        ]:
            member = tarfile.TarInfo("package/" + name)
            member.mode = mode
            member.size = len(content)
            pkg.addfile(member, BytesIO(content))


expected = {f"probe-{target}.{ext}" for target in targets for ext in ("json", "tar.gz")}
if {file.name for file in source.iterdir()} != expected:
    raise SystemExit("Expected the complete probe build matrix")

output.mkdir()
sums = []
optional = {}
for target, platform in targets.items():
    report = json.loads((source / f"probe-{target}.json").read_text())
    if report["revision"] != revision or report["target"] != target:
        raise SystemExit(f"Wrong revision or target for {target}")
    asset = f"probe-{target}.tar.gz"
    archive = source / asset
    sums.append(f"{sha256(archive.read_bytes()).hexdigest()}  {asset}\n")
    os_name, arch = platform.split("-")
    executable = "probe.exe" if os_name == "win32" else "probe"
    with tarfile.open(archive, "r:gz") as tar:
        if tar.getnames() != [executable] or not tar.getmember(executable).isfile():
            raise SystemExit(f"Invalid archive {asset}")
        data = tar.extractfile(executable).read()
    name = f"@fixture/probe-{platform}"
    optional[name] = version
    pack(f"{target}.tgz", dict(name=name, os=[os_name], cpu=[arch]), executable, data)

pack("launcher.tgz", dict(name="@fixture/probe", bin={"probe": "bin/probe.cjs"},
                          optionalDependencies=optional),
     "probe.cjs", Path(__file__).with_name("package-launcher.cjs").read_bytes())
(output / "SHA256SUMS").write_text("".join(sums))
shutil.copyfile(Path(__file__).with_name("package-install.sh"), output / "install.sh")
