#!/usr/bin/env python3
"""Build a deterministic single-file executable Python zipapp for aico-root-watch.py.

Called by packages/tether/scripts/install-release.sh when installing from a source
checkout so ~/.local/lib/tether/scripts/aico-root-watch.py (and signed remote
Tether releases under RELEASE_FILES) remains one self-contained executable file
with zero external import dependencies.
"""

from __future__ import annotations

import io
import os
import sys
import zipfile
from pathlib import Path

FIXED_ZIP_TIME = (1980, 1, 1, 0, 0, 0)
SHEBANG = b"#!/usr/bin/env python3\n"


def build_zipapp_bytes(steward_dir: Path) -> bytes:
    """Return deterministic executable zipapp bytes containing __main__.py and aico_cli/*."""
    entry = steward_dir / "aico-root-watch.py"
    pkg_dir = steward_dir / "aico_cli"
    if not entry.is_file():
        raise FileNotFoundError(f"missing entrypoint: {entry}")
    if not pkg_dir.is_dir():
        raise FileNotFoundError(f"missing package directory: {pkg_dir}")

    buf = io.BytesIO()
    buf.write(SHEBANG)
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        entries: list[tuple[str, bytes]] = [("__main__.py", entry.read_bytes())]
        for path in sorted(pkg_dir.rglob("*.py")):
            if "__pycache__" in path.parts or path.name == "bundle.py":
                continue
            rel = path.relative_to(steward_dir).as_posix()
            entries.append((rel, path.read_bytes()))
        for arcname, content in entries:
            info = zipfile.ZipInfo(arcname, date_time=FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, content)
    return buf.getvalue()


def write_zipapp(steward_dir: Path, output_path: Path) -> None:
    """Write the deterministic executable zipapp to output_path with mode 0755."""
    data = build_zipapp_bytes(steward_dir)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_bytes(data)
    os.chmod(output_path, 0o755)


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 2:
        print("usage: bundle.py STEWARD_DIR OUTPUT_PATH", file=sys.stderr)
        return 2
    write_zipapp(Path(args[0]), Path(args[1]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
