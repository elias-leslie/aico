"""Bound provider operations. Only fixed messages may cross the grant socket."""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import stat
from pathlib import Path
from typing import Any, Protocol

FAILURES = (OSError, http.client.HTTPException, ValueError, TypeError, KeyError, AttributeError, RecursionError)


class Refused(ValueError):
    """A safe error for the requester, without provider text or credentials."""


class Change(Protocol):
    """Immutable value compared across the tap. An optional key deduplicates a remote request."""

    @property
    def review(self) -> str: ...
    def binding(self, agent: str) -> str: ...
    def apply(self, client: Any) -> None: ...


class Provider(Protocol):
    @property
    def KIND(self) -> str: ...
    @property
    def POLICY(self) -> str: ...
    @property
    def TITLE(self) -> str: ...
    @property
    def NOTICE(self) -> str: ...
    @property
    def RESULT(self) -> str: ...
    @property
    def UNCONFIRMED(self) -> str: ...
    @property
    def FAILED(self) -> str: ...

    def prepare(self, cfg: dict, msg: dict) -> tuple[Change, Any]: ...


def operation_key(kind: str, change: Change) -> str | None:
    key = getattr(change, "key", None)
    if key is None:
        return None
    if not isinstance(key, str) or not key:
        raise Refused("Missing operation identity.")
    return f"{kind}:{key}"


def unique_fields(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate grant request field")
    return fields


def private_record(path: Path) -> dict:
    # A fixed file under the service's private credential directory. Never a
    # caller-selected path, normal login, child environment or generic grant.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd) as handle:
        st = os.fstat(handle.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != 0 or st.st_mode & 0o077 or st.st_nlink != 1:
            raise Refused("Expected a private root-owned credential.")
        data = json.load(handle, object_pairs_hook=unique_fields)
    if not isinstance(data, dict):
        raise Refused("Missing provider credential.")
    return data


def credential(path: Path) -> dict:
    data = private_record(path)
    if not isinstance(data.get("token"), str) or not data["token"].strip():
        raise Refused("Missing provider credential.")
    return data


def canonical(record: dict) -> str:
    return json.dumps(record, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(record: dict) -> str:
    return hashlib.sha256(canonical(record).encode()).hexdigest()
