"""Build the standalone CMS. Only the explicitly listed distribution sources enter the archive."""

import argparse
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
DISTRIBUTION = (
    "README.md", "VERSION", "LICENSE", "LICENSE-SCOPE.md", "THEME-SPEC.md", "CLAUDE.md", "MOBILE.md",
    "cms.ps1", "netlify.toml",
    "cms/cli.mjs", "cms/files.mjs", "cms/history.mjs", "cms/netlify.mjs", "cms/preview.mjs", "cms/site.mjs",
    "cms/mobile-owner.mjs", "cms/mobile-release.mjs", "cms/mobile-sync.mjs",
    "cms/mobile/blob-store.mjs", "cms/mobile/content.mjs", "cms/mobile/deployment.mjs", "cms/mobile/http.mjs",
    "cms/mobile/mcp.mjs", "cms/mobile/package.json", "cms/mobile/package-lock.json",
    "cms/mobile/provider.mjs", "cms/mobile/state.mjs",
)


def build(destination):
    destination = Path(destination).resolve()
    destination.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=destination.parent, delete=False) as handle:
        temporary = Path(handle.name)
    try:
        with ZipFile(temporary, "w") as archive:
            for name in sorted(DISTRIBUTION):
                source = ROOT / name
                if source.resolve() != source or not source.is_file():
                    raise ValueError(f"Missing or linked source: {name}")
                info = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                archive.writestr(info, source.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)
        with ZipFile(temporary) as archive:
            if archive.testzip() or len(archive.namelist()) != len(set(DISTRIBUTION)):
                raise ValueError("Invalid CMS archive")
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)
    return sha256(destination.read_bytes()).hexdigest()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "dist" / "agent-cms.zip")
    output = parser.parse_args().output
    print(build(output), output.name)
