"""Log redaction: email, IPs, bearer/tokens, long opaque strings, and explicitly registered secrets."""

from __future__ import annotations

import logging
import re

_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)bearer\s+[A-Za-z0-9._~+/=-]+"), "Bearer [redacted]"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[email]"),
    (re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}\b"), "[ip]"),
    (re.compile(r"\b(?:[0-9A-Fa-f]{1,4}:){2,7}[0-9A-Fa-f]{0,4}\b"), "[ip]"),
    (re.compile(r"(?i)\b(duid|did|localkey|local_key|token|rriot|password|secret)\b(['\"]?\s*[:=]\s*['\"]?)[^\s,'\"}]+"), r"\1\2[redacted]"),
    (re.compile(r"\b[A-Za-z0-9_-]{24,}\b"), "[redacted]"),
]
_extra: set[str] = set()


def register_secret(value: str | None) -> None:
    """Make an exact value (token, duid, local key...) always redacted, whatever its shape."""
    if value and len(value) >= 4:
        _extra.add(value)


def redact(text: str) -> str:
    for s in sorted(_extra, key=len, reverse=True):
        text = text.replace(s, "[redacted]")
    for pat, repl in _PATTERNS:
        text = pat.sub(repl, text)
    return text


class RedactingFilter(logging.Filter):
    """Attach to every handler. Rewrites message and traceback text so nothing sensitive leaves the process."""

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg = redact(record.getMessage())
        record.args = None
        if record.exc_info:
            record.exc_text = redact(logging.Formatter().formatException(record.exc_info))
            record.exc_info = None
        elif record.exc_text:
            record.exc_text = redact(record.exc_text)
        return True


def setup_logging(level: int = logging.INFO, stream=None) -> logging.Logger:
    handler = logging.StreamHandler(stream)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    handler.addFilter(RedactingFilter())
    root = logging.getLogger()
    for h in list(root.handlers):
        root.removeHandler(h)
    root.addHandler(handler)
    root.setLevel(level)
    for noisy in ("roborock", "aiomqtt", "paho", "aiohttp", "asyncio"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    return logging.getLogger("roborock_sidecar")
