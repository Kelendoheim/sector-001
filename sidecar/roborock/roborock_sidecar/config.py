"""Configuration from environment variables only. Secrets never come from argv."""

from __future__ import annotations

import ipaddress
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Mapping

MIN_TOKEN_LEN = 16
MIN_CACHE_TTL_S = 60
DEFAULT_PORT = 8008
CREDENTIALS_NAME = "credentials.json"


class ConfigError(ValueError):
    """Raised with a fixed message that never contains a secret value."""


def require_loopback(host: str) -> str:
    """Return the canonical loopback address or raise. Hostnames other than 'localhost' are refused."""
    if host == "localhost":
        return "127.0.0.1"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        raise ConfigError("bind address must be a literal loopback IP (127.0.0.1 or ::1)") from None
    if not ip.is_loopback:
        raise ConfigError("refusing to bind to a non-loopback address; the sidecar is loopback-only")
    return str(ip)


def default_state_dir(env: Mapping[str, str]) -> Path:
    if env.get("ROBOROCK_STATE_DIR"):
        return Path(env["ROBOROCK_STATE_DIR"])
    if env.get("STATE_DIRECTORY"):  # set by systemd StateDirectory=
        return Path(env["STATE_DIRECTORY"].split(":")[0])
    return Path.home() / ".local" / "state" / "roborock-sidecar"


@dataclass(frozen=True)
class Config:
    token: str = field(repr=False)
    host: str = "127.0.0.1"
    port: int = DEFAULT_PORT
    state_dir: Path = Path(".")
    credentials_file: Path = Path(CREDENTIALS_NAME)
    cache_ttl_s: float = MIN_CACHE_TTL_S


def load_config(env: Mapping[str, str] | None = None) -> Config:
    env = os.environ if env is None else env
    token = env.get("ROBOROCK_SIDECAR_TOKEN", "")
    if len(token) < MIN_TOKEN_LEN:
        raise ConfigError(f"ROBOROCK_SIDECAR_TOKEN must be set and at least {MIN_TOKEN_LEN} characters")
    host = require_loopback(env.get("ROBOROCK_SIDECAR_HOST", "127.0.0.1"))
    try:
        port = int(env.get("ROBOROCK_SIDECAR_PORT", str(DEFAULT_PORT)))
        ttl = float(env.get("ROBOROCK_CACHE_TTL_S", str(MIN_CACHE_TTL_S)))
    except ValueError:
        raise ConfigError("ROBOROCK_SIDECAR_PORT and ROBOROCK_CACHE_TTL_S must be numbers") from None
    if not 1 <= port <= 65535:
        raise ConfigError("ROBOROCK_SIDECAR_PORT out of range")
    if ttl < MIN_CACHE_TTL_S:
        raise ConfigError(f"ROBOROCK_CACHE_TTL_S must be at least {MIN_CACHE_TTL_S} (cloud rate limits)")
    state_dir = default_state_dir(env)
    cred = Path(env["ROBOROCK_CREDENTIALS_FILE"]) if env.get("ROBOROCK_CREDENTIALS_FILE") else state_dir / CREDENTIALS_NAME
    return Config(token=token, host=host, port=port, state_dir=state_dir, credentials_file=cred, cache_ttl_s=ttl)


def load_state_paths(env: Mapping[str, str] | None = None) -> Path:
    """Credentials file path only (the login tool needs no token)."""
    env = os.environ if env is None else env
    if env.get("ROBOROCK_CREDENTIALS_FILE"):
        return Path(env["ROBOROCK_CREDENTIALS_FILE"])
    return default_state_dir(env) / CREDENTIALS_NAME
