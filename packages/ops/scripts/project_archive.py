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
from collections import Counter
from contextlib import closing, contextmanager
from pathlib import Path

FORMAT = "aico.project-archive.v1"
SIDECARS = ("-wal", "-journal", "-shm")
SQLITE = (".db", ".sqlite", ".sqlite3")
SQLITE_HEADER = b"SQLite format 3\x00"
# Explicit selection is still subject to these privacy invariants. A path
# alone cannot vouch for arbitrary credentials embedded within source.
DOTFILES = {".gitignore", ".gitattributes", ".gitkeep", ".dockerignore", ".editorconfig",
            ".prettierignore", ".eslintignore", ".npmignore", ".nvmrc", ".node-version", ".python-version"}
SOURCE = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".scss", ".vue", ".svelte",
          ".py", ".rs", ".go", ".swift", ".java", ".kt", ".rb", ".cs", ".php", ".html", ".md")
PRIVATE = re.compile(
    r"^id_(?:rsa|dsa|ed25519|ecdsa)(?:[.]|$)"
    r"|(?:^|[\W_])(?:secrets?|credentials?|tokens?|passwords?|passphrases?|cookies?|"
    r"(?:private|ssh|api|access)[-_ ]?keys?|client[-_ ]?secrets?|service[-_ ]?accounts?(?:[-_ ]?keys?)?|"
    r"(?:access|refresh)[-_ ]?token)(?:[\W_]|$)"
    r"|\.(?:pem|key|p8|p12|pfx|jks|gpg|kdbx|age|ovpn|env)(?:[.]|$)", re.IGNORECASE,
)
SENSITIVE = re.compile(r"(?:^|[\W_])(?:oauth2?|logins?|auth|env)(?:[\W_]|$)", re.IGNORECASE)
CONFIG = re.compile(r"(?:^|[\W_])(?:config|settings|local|production|staging|dev)(?:[\W_]|$)", re.IGNORECASE)
CAMEL = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
INVALID = re.compile(r"[\\:\x00-\x1f]")


def _excluded(path, directory=False):
    # Distinguish src/auth/login.tsx from auth/session.json while rejecting
    # credential names such as personalAccessToken.json and myApiKey.js.
    source = path.name.lower().endswith(SOURCE) and not CONFIG.search(CAMEL.sub("_", path.name))
    for index, part in enumerate(path.parts):
        name = unicodedata.normalize("NFKC", part).strip()
        if name.startswith(".") and (directory or name not in DOTFILES or index + 1 != len(path.parts)):
            return "hidden"
        if name.lower() in ("node_modules", "__pycache__", "venv"):
            return "dependencies"
        words = CAMEL.sub("_", name)
        if PRIVATE.search(words) or PRIVATE.search(name):
            return "private"
        if directory is False and not source and (SENSITIVE.search(words) or SENSITIVE.search(name)):
            return "private"
    return None


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _relative(name, *, directory=None):
    _require(isinstance(name, str) and name and not INVALID.search(name),
             "Choose a relative project path.")
    path = Path(name)
    _require(path.parts and not path.is_absolute() and str(path) == name
             and not _excluded(path, directory=directory),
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


def _reserved(name):
    return name.endswith(("-shm", "-wal")) or (
        name.endswith("-journal") and name[:-len("-journal")].lower().endswith(SQLITE))


def _header(parent, name, prefix):
    try:
        if not stat.S_ISREG(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
            return False
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except FileNotFoundError:
        return False
    with os.fdopen(fd, "rb") as stream:
        return stream.read(len(prefix)) == prefix


def _sidecar(parent, name):
    # "exchange-journal" can be an ordinary project note. Also recognize
    # rollback journals of extensionless databases and orphan hot journals.
    return _reserved(name) or (name.endswith("-journal") and (
        _header(parent, name.removesuffix("-journal"), SQLITE_HEADER)
        or _header(parent, name, bytes.fromhex("d9d505f920a163d7"))))


def _inventory(root, include, required, excluded=None):
    _require(root.is_dir() and isinstance(include, list) and isinstance(required, list),
             "Invalid project selection.")
    files, journals = {}, {}
    sidecars = set()

    def select(parent, relative, explicit=False):
        name = relative.name
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        folder = stat.S_ISDIR(info.st_mode)
        reason = _excluded(relative, directory=folder)
        if reason:
            _require(not explicit, "Excluded project input.")
            if excluded is not None:
                excluded[str(relative)] = reason
            return
        if folder:
            fd = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            try:
                for child in os.listdir(fd):
                    select(fd, relative / child)
            finally:
                os.close(fd)
            return
        _require(not INVALID.search(str(relative)), "Unsafe project file name.")
        stamp = _stamp(info)
        if _sidecar(parent, name):
            _require(not explicit, "Include the database instead of its sidecars.")
            sidecars.add(str(relative).rsplit("-", 1)[0])
            return
        files[str(relative)] = stamp
        # Include journals even when the policy only names the database.
        for suffix in SIDECARS:
            try:
                info = os.stat(name + suffix, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if _sidecar(parent, name + suffix):
                stamp = _stamp(info)
                if suffix != "-shm":  # Lock coordination bytes do not represent commits.
                    journals[str(relative) + suffix] = stamp

    for name in include:
        relative = _relative(name)
        _require(not _reserved(name), "Include the database instead of its sidecars.")
        path = _absolute(root / relative)
        try:
            path.lstat()
        except FileNotFoundError:
            continue  # Optional and absent. Never skip errors traversing an existing input.
        with _directory(path.parent) as parent:
            select(parent, relative, True)
    _require(sidecars.issubset(files), "Database sidecar has no matching database.")
    _require(files, "The project selection contains no eligible files.")
    for name in required:
        _relative(name)
        _require(name in files or any(key.startswith(name + "/") for key in files),
                 "Required project input is missing or excluded.")
    return _revision(root), files, journals


def summary(root: Path, include: list[str], required: list[str]) -> dict:
    """Count selected source bytes, including journals. Skipped directories count once."""
    skipped = {}
    _, files, journals = _inventory(_absolute(root), include, required, skipped)
    size = sum(row[2] for group in (files, journals) for row in group.values())
    # Estimate the plain tar and one scratch replay, not repository growth.
    scratch = 2 * size + len(files) * 4 * tarfile.BLOCKSIZE + 2 * tarfile.RECORDSIZE
    return {"files": len(files), "bytes": size, "estimatedScratchBytes": scratch,
            "excluded": len(skipped), "excludedByCategory": dict(Counter(skipped.values()))}


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def fingerprint(root: Path, include: list[str], required: list[str]) -> str:
    """Fast metadata comparison. Content checksums are made on capture."""
    revision, files, journals = _inventory(_absolute(root), include, required)
    # Keep existing receipts valid if the selected input set is unchanged.
    return hashlib.sha256(_json((revision, files | journals))).hexdigest()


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
def _contents(root, name, files, journals, scratch):
    with _read(root, name, files) as source:
        sides = [name + suffix for suffix in SIDECARS if name + suffix in journals]
        sqlite = source.peek(16).startswith(SQLITE_HEADER)
        if not sqlite:
            _require(not sides and not name.lower().endswith(SQLITE), "Invalid SQLite input.")
            yield source
            return
        with tempfile.TemporaryDirectory(dir=scratch) as temp:
            database = Path(temp) / "snapshot.db"
            with database.open("xb") as dest:
                shutil.copyfileobj(source, dest)
            for side in sides:
                with _read(root, side, journals) as journal, Path(str(database) + side[len(name):]).open("xb") as dest:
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
    revision, files, journals = _inventory(root, include, required)
    entries = {}
    fd = os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream, tarfile.open(fileobj=stream, mode="w|") as tar:
            for name in sorted(files):
                with _contents(root, name, files, journals, output.parent) as source:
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
        _require((revision, files, journals) == _inventory(root, include, required), "Project changed during capture.")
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
                    path = stage / _relative(name, directory=False)
                    _require(name not in entries and not _reserved(name), "Invalid project member.")
                    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    reader = _HashReader(source)
                    with path.open("xb") as target:
                        os.fchmod(target.fileno(), member.mode)
                        shutil.copyfileobj(reader, target)
                    entries[name] = {"size": member.size, "mode": member.mode, "sha256": reader.digest.hexdigest()}
        _require(entries and manifest, "Incomplete project archive.")
        for name in entries:
            if name.endswith("-journal"):
                path = stage / name
                with _directory(path.parent) as parent:
                    _require(not _sidecar(parent, path.name), "Unexpected rollback journal.")
        value = json.loads(manifest)
        _require(isinstance(value, dict), "Invalid archive manifest.")
        revision = value.get("revision")
        _require(revision is None or isinstance(revision, str) and re.fullmatch("[0-9a-f]{40}(?:[0-9a-f]{24})?", revision),
                 "Invalid revision.")
        _require(manifest == _manifest(revision, entries), "Project archive verification failed.")
        _require(not os.path.lexists(dest), "Choose a new restore folder.")
        stage.rename(dest)
        return _receipt(revision, entries)
