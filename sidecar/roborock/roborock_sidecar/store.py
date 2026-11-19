"""Credential file handling: directory 0700, file 0600, atomic write, permissions checked on read."""

from __future__ import annotations

import json
import os
import stat
import tempfile
from pathlib import Path
from typing import Any


class CredentialsError(Exception):
    """Credentials missing, unreadable, malformed or too widely readable. Message is fixed text."""


def save_credentials(path: Path, email: str, user_data: dict[str, Any]) -> None:
    d = path.parent
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(d, 0o700)
    payload = json.dumps({"version": 1, "email": email, "user_data": user_data})
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".cred-")  # mkstemp creates the file 0600
    try:
        with os.fdopen(fd, "w") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def signature(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size)


def load_credentials(path: Path) -> dict[str, Any]:
    try:
        st = path.stat()
    except OSError:
        raise CredentialsError("credentials file not found") from None
    if not stat.S_ISREG(st.st_mode):
        raise CredentialsError("credentials path is not a regular file")
    if st.st_mode & 0o077:
        raise CredentialsError("credentials file must not be readable by group or others (chmod 600)")
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        raise CredentialsError("credentials file is unreadable or not valid JSON") from None
    if not isinstance(data, dict) or not isinstance(data.get("email"), str) or not isinstance(data.get("user_data"), dict):
        raise CredentialsError("credentials file has an unexpected shape")
    return data
