"""`roborock-login`: one-shot interactive login, run by the owner in a terminal.
Never retries, never reads secrets from argv, never logs the email or code."""

from __future__ import annotations

import asyncio
import getpass
import sys
from typing import Any, Callable

from .config import ConfigError, load_state_paths
from .store import save_credentials


async def _login(email: str, ask_code: Callable[[], str], client_factory: Callable[[str], Any]) -> dict[str, Any]:
    client = client_factory(email)
    await client.request_code()                 # exactly one code request
    code = ask_code().strip()
    user_data = await client.code_login(code)   # exactly one login attempt
    return user_data.as_dict()


def _default_client(email: str) -> Any:
    from roborock.web_api import RoborockApiClient  # lazy: tests never import the library
    return RoborockApiClient(email)


def main(argv: list[str] | None = None, *, client_factory: Callable[[str], Any] = _default_client,
         ask_email: Callable[[], str] | None = None, ask_code: Callable[[], str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv:
        print("roborock-login takes no arguments (secrets must never be on the command line). "
              "Set ROBOROCK_STATE_DIR to choose where the session is saved.", file=sys.stderr)
        return 2
    if ask_email is None and not sys.stdin.isatty():
        print("roborock-login must run in an interactive terminal.", file=sys.stderr)
        return 2
    try:
        cred_path = load_state_paths()
    except ConfigError as e:
        print(f"config error: {e}", file=sys.stderr)
        return 2
    email = (ask_email or (lambda: input("Roborock account email: ")))().strip()
    if "@" not in email:
        print("That does not look like an email address.", file=sys.stderr)
        return 2
    print("Requesting a one-time code (Roborock emails it to you). It is requested once; this tool never retries.")
    try:
        user_data = asyncio.run(_login(email, ask_code or (lambda: getpass.getpass("Code from the email: ")), client_factory))
    except Exception:  # noqa: BLE001 - library messages can echo the email; print fixed text only
        print("Login failed. Nothing was saved and nothing was retried. Wait a while before trying again "
              "(Roborock throttles repeated attempts), then re-run roborock-login.", file=sys.stderr)
        return 1
    save_credentials(cred_path, email, user_data)
    print(f"Login successful. Session saved to {cred_path} (mode 0600). Start or restart roborock-sidecar.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
