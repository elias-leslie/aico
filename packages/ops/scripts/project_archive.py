"""Private, deterministic project snapshots. The caller owns encryption and transport.

The allowlist is a positive selection of project data, never a home directory.
Only regular files are carried. Database sidecars participate in change detection
but never travel separately from the committed state they describe.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import tarfile
import tempfile
import unicodedata
from contextlib import closing, contextmanager
from pathlib import Path

FORMAT = "aico.project-archive.v1"
SIDECARS = ("-wal", "-journal", "-shm")
SQLITE = (".db", ".sqlite", ".sqlite3")
# Privacy invariants apply to nested entries even when a parent is selected.
PRIVATE = re.compile(
    r"^\.|^(?:node_modules|__pycache__|venv|id_(?:rsa|dsa|ed25519|ecdsa))(?:[.]|$)"
    r"|(?:^|[\W_])(?:secrets?|credentials?|oauth2?|tokens?|logins?|passwords?|auth|cookies|"
    r"private[-_ ]?keys?|client[-_ ]?secrets?|api[-_ ]?keys?|service[-_ ]?accounts?(?:[-_ ]?keys?)?|"
    r"(?:access|refresh)[-_ ]?token|env)(?:[\W_]|$)"
    r"|\.(?:pem|key|p8|p12|pfx|jks|gpg|kdbx|age|ovpn)(?:[.]|$)", re.IGNORECASE,
)


def _private(name):
    return PRIVATE.search(unicodedata.normalize("NFKC", name).strip())


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _relative(name):
    _require(isinstance(name, str) and name and not re.search(r"[\\:\x00-\x1f]", name),
             "Choose a relative project path.")
    path = Path(name)
    _require(path.parts and not path.is_absolute() and str(path) == name
             and not any(_private(part) for part in path.parts),
             "Unsafe or excluded project path.")
    return path


def _absolute(path):
    path = Path(path).absolute()
    _require(path != Path("/") and path.resolve() == path, "Use a plain path without links.")
    return path


def _revision(root):
    if not os.path.lexists(root / ".git"):
        return None
    _require(not (root / ".git").is_symlink(), "Git path is a link.")
    result = subprocess.run(["git", "rev-parse", "--verify", "HEAD"], cwd=root,
                            env={"PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1",
                                 "GIT_CONFIG_GLOBAL": os.devnull, "GIT_OPTIONAL_LOCKS": "0"},
                            stdin=subprocess.DEVNULL, capture_output=True, check=False)
    revision = result.stdout.strip()
    _require(not result.returncode and re.fullmatch(rb"[0-9a-f]{40}(?:[0-9a-f]{24})?", revision),
             "Cannot verify the project revision.")
    return revision.decode("ascii")


def _stamp(info):
    _require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
             "Project files must be regular files without links.")
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_mode)


@contextmanager
def _directory(path):
    # Resolve each directory by descriptor. Concurrent replacement of any
    # ancestor must never redirect reads into another project or a profile.
    fd = os.open("/", os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def _inventory(root, include, required):
    _require(root.is_dir() and isinstance(include, list) and isinstance(required, list),
             "Invalid project selection.")
    files = {}
    sidecars = set()

    def select(parent, relative):
        name = relative.name
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            fd = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            try:
                for child in os.listdir(fd):
                    if not _private(child):
                        select(fd, _relative(str(relative / child)))
            finally:
                os.close(fd)
        elif name.endswith(SIDECARS):
            _stamp(info)
            sidecars.add(str(relative).rsplit("-", 1)[0])
        else:
            files[str(relative)] = _stamp(info)
            # Include journals even when the policy only names the database.
            for suffix in SIDECARS:
                try:
                    info = os.stat(name + suffix, dir_fd=parent, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                stamp = _stamp(info)
                if suffix != "-shm":  # Readers change the shared lock index.
                    files[str(relative) + suffix] = stamp

    for name in include:
        relative = _relative(name)
        _require(not name.endswith(SIDECARS), "Include the database instead of its sidecars.")
        path = _absolute(root / relative)
        try:
            path.lstat()
        except FileNotFoundError:
            continue  # Optional and absent. Never skip errors traversing an existing input.
        with _directory(path.parent) as parent:
            select(parent, relative)
    _require(sidecars.issubset(files), "Database sidecar has no matching database.")
    _require(files, "The project selection contains no eligible files.")
    for name in required:
        _relative(name)
        _require(not name.endswith(SIDECARS) and (name in files or any(key.startswith(name + "/") for key in files)),
                 "Required project input is missing or excluded.")
    return _revision(root), files


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def fingerprint(root: Path, include: list[str], required: list[str]) -> str:
    """Fast metadata comparison. Content checksums are made on capture."""
    return hashlib.sha256(_json(_inventory(_absolute(root), include, required))).hexdigest()


@contextmanager
def _read(root, name, files):
    path = root / name
    with _directory(path.parent) as parent:
        source = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(source, "rb") as stream:
        _require(_stamp(os.fstat(source)) == files[name], "Project changed during capture.")
        yield stream


def _flatten(database):
    # Only SQLite in isolated scratch opens these copies. That includes recovery of
    # hot rollback journals and WAL commits, without writing lock files on the guest.
    try:
        with closing(sqlite3.connect(database)) as conn:
            conn.execute("PRAGMA trusted_schema=OFF")
            _require(conn.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",),
                     "Could not consolidate database journals.")
            _require(conn.execute("PRAGMA quick_check").fetchone() == ("ok",),
                     "Database consistency check failed.")
    except sqlite3.Error:
        raise ValueError("Database recovery or integrity check failed.") from None


@contextmanager
def _contents(root, name, files, scratch):
    with _read(root, name, files) as source:
        sides = [name + suffix for suffix in SIDECARS if name + suffix in files]
        sqlite = source.peek(16).startswith(b"SQLite format 3\x00")
        if not sqlite:
            _require(not sides and not name.lower().endswith(SQLITE), "Invalid SQLite input.")
            yield source
            return
        with tempfile.TemporaryDirectory(dir=scratch) as temp:
            database = Path(temp) / "snapshot.db"
            with database.open("xb") as dest:
                shutil.copyfileobj(source, dest)
            for side in sides:
                with _read(root, side, files) as journal, Path(str(database) + side[len(name):]).open("xb") as dest:
                    shutil.copyfileobj(journal, dest)
            _flatten(database)
            with database.open("rb") as merged:
                yield merged


class _HashReader:
    def __init__(self, stream):
        self.stream = stream
        self.digest = hashlib.sha256()

    def read(self, size):
        data = self.stream.read(size)
        self.digest.update(data)
        return data


def _manifest(revision, entries):
    return _json({"format": FORMAT, "revision": revision, "files": entries})


def _receipt(revision, entries):
    return {"format": FORMAT, "revision": revision, "files": len(entries),
            "bytes": sum(row["size"] for row in entries.values()),
            "sha256": hashlib.sha256(_manifest(revision, entries)).hexdigest()}


def capture(root: Path, include: list[str], required: list[str], output: Path) -> dict:
    """Create a new private tar. Reject the generation if any selected input changed."""
    root, output = _absolute(root), _absolute(output)
    revision, files = _inventory(root, include, required)
    entries = {}
    fd = os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream, tarfile.open(fileobj=stream, mode="w|") as tar:
            for name in sorted(files):
                if name.endswith(SIDECARS):
                    continue
                with _contents(root, name, files, output.parent) as source:
                    member = tarfile.TarInfo("files/" + name)
                    member.size = os.fstat(source.fileno()).st_size
                    member.mode = 0o700 if files[name][-1] & stat.S_IXUSR else 0o600
                    reader = _HashReader(source)
                    tar.addfile(member, reader)
                    entries[name] = {"size": member.size, "mode": member.mode, "sha256": reader.digest.hexdigest()}
            manifest = _manifest(revision, entries)
            member = tarfile.TarInfo("manifest.json")
            member.mode, member.size = 0o600, len(manifest)
            tar.addfile(member, io.BytesIO(manifest))
        _require((revision, files) == _inventory(root, include, required), "Project changed during capture.")
        return _receipt(revision, entries)
    except BaseException:
        output.unlink(missing_ok=True)
        raise


def restore(archive: Path, dest: Path) -> dict:
    """Verify all entries in a private staging area. Never run archived code or hooks."""
    archive, dest = _absolute(archive), _absolute(dest)
    _require(archive.is_file() and not os.path.lexists(dest), "Choose an archive and a new restore folder.")
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        stage = Path(temp) / "project"
        stage.mkdir(mode=0o700)
        entries = {}
        manifest = None
        with tarfile.open(archive, "r:") as tar:
            for member in tar:
                _require(member.type == tarfile.REGTYPE and member.sparse is None
                         and member.mode in (0o600, 0o700) and member.size >= 0 and manifest is None,
                         "Unexpected archive entry.")
                source = tar.extractfile(member)
                if source is None:
                    raise ValueError("Missing project archive entry.")
                with source:
                    if member.name == "manifest.json":
                        _require(member.size <= len(_manifest("f" * 64, entries)), "Invalid manifest size.")
                        manifest = source.read()
                        continue
                    _require(member.name.startswith("files/"), "Unexpected archive path.")
                    name = member.name.removeprefix("files/")
                    path = stage / _relative(name)
                    _require(name not in entries and not name.endswith(SIDECARS), "Invalid project member.")
                    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    reader = _HashReader(source)
                    with path.open("xb") as target:
                        os.fchmod(target.fileno(), member.mode)
                        shutil.copyfileobj(reader, target)
                    entries[name] = {"size": member.size, "mode": member.mode, "sha256": reader.digest.hexdigest()}
        _require(entries and manifest, "Incomplete project archive.")
        value = json.loads(manifest)
        _require(isinstance(value, dict), "Invalid archive manifest.")
        revision = value.get("revision")
        _require(revision is None or isinstance(revision, str) and re.fullmatch("[0-9a-f]{40}(?:[0-9a-f]{24})?", revision),
                 "Invalid revision.")
        _require(manifest == _manifest(revision, entries), "Project archive verification failed.")
        _require(not os.path.lexists(dest), "Choose a new restore folder.")
        stage.rename(dest)
        return _receipt(revision, entries)
