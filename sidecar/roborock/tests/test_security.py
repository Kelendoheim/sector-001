import io
import logging
import os
import stat
import sys

import pytest

from roborock_sidecar import login as login_mod
from roborock_sidecar.redact import RedactingFilter, redact, register_secret, setup_logging
from roborock_sidecar.store import CredentialsError, load_credentials, save_credentials

from .conftest import FAKE_DUID, FAKE_EMAIL, TOKEN, get


def _capture():
    buf = io.StringIO()
    setup_logging(logging.DEBUG, buf)
    return buf


def test_redact_patterns():
    s = redact(f"user {FAKE_EMAIL} ip 192.168.1.20 and fd00::1:2:3 Bearer abc.def-123 localkey=ABCD1234 duid: {FAKE_DUID}")
    for leak in (FAKE_EMAIL, "192.168.1.20", "abc.def-123", "ABCD1234", FAKE_DUID, "fd00::1:2:3"):
        assert leak not in s


def test_registered_secret_redacted_even_if_odd_shape():
    register_secret("weird!secret")
    assert "weird!secret" not in redact("x weird!secret y")


def test_no_secrets_in_logs_through_server_and_failures(live, backend):
    register_secret(TOKEN)
    buf = _capture()
    logging.getLogger("roborock_sidecar.http").setLevel(logging.DEBUG)
    get(live, "/status", "wrong-token-wrong-token")
    get(live, f"/status?token={TOKEN}", None)
    backend.raises = RuntimeError(f"failed for {FAKE_EMAIL} at 10.20.30.40 duid={FAKE_DUID} Bearer {TOKEN}")
    get(live, "/status")
    logging.getLogger("t").exception("explode %s", f"{FAKE_EMAIL} 10.20.30.40", exc_info=RuntimeError(f"{FAKE_EMAIL} {TOKEN}"))
    out = buf.getvalue()
    assert out  # something was logged
    for leak in (TOKEN, "wrong-token-wrong-token", FAKE_EMAIL, "10.20.30.40", FAKE_DUID):
        assert leak not in out


def test_filter_scrubs_tracebacks():
    buf = _capture()
    try:
        raise ValueError(f"bad {FAKE_EMAIL}")
    except ValueError:
        logging.getLogger("x").exception("oops")
    assert FAKE_EMAIL not in buf.getvalue() and "oops" in buf.getvalue()


def test_credentials_saved_0600_in_0700_dir(tmp_path):
    p = tmp_path / "newdir" / "credentials.json"
    save_credentials(p, FAKE_EMAIL, {"token": "t" * 30})
    assert stat.S_IMODE(p.stat().st_mode) == 0o600
    assert stat.S_IMODE(p.parent.stat().st_mode) == 0o700
    assert load_credentials(p)["email"] == FAKE_EMAIL
    assert [f.name for f in p.parent.iterdir()] == ["credentials.json"]  # no temp files left


def test_world_readable_credentials_refused(cred):
    os.chmod(cred, 0o644)
    with pytest.raises(CredentialsError) as e:
        load_credentials(cred)
    assert FAKE_EMAIL not in str(e.value)


@pytest.mark.parametrize("content", ["not json", "[]", '{"email": 1, "user_data": {}}', '{"email": "a@b.co"}'])
def test_malformed_credentials_rejected(tmp_path, content):
    p = tmp_path / "c.json"
    p.write_text(content)
    os.chmod(p, 0o600)
    with pytest.raises(CredentialsError):
        load_credentials(p)


# ---- login CLI ---------------------------------------------------------
class FakeUserData:
    def as_dict(self):
        return {"token": "fake-login-token-abcdefghijkl", "rruid": "rr1", "rriot": {"u": "u"}}


class FakeClient:
    instances: list = []

    def __init__(self, email, fail=False):
        self.email, self.fail, self.requests, self.logins = email, fail, 0, 0
        FakeClient.instances.append(self)

    async def request_code(self):
        self.requests += 1

    async def code_login(self, code):
        self.logins += 1
        if self.fail:
            raise RuntimeError(f"bad code {code} for {self.email}")
        return FakeUserData()


def test_login_cli_rejects_argv_and_never_calls_library(monkeypatch, capsys):
    FakeClient.instances.clear()
    rc = login_mod.main(["--email", FAKE_EMAIL], client_factory=FakeClient)
    assert rc == 2 and FakeClient.instances == []
    assert FAKE_EMAIL not in capsys.readouterr().err


def test_login_cli_success_saves_0600_and_asks_once(tmp_path, monkeypatch, capsys):
    FakeClient.instances.clear()
    p = tmp_path / "st" / "credentials.json"
    monkeypatch.setenv("ROBOROCK_CREDENTIALS_FILE", str(p))
    rc = login_mod.main([], client_factory=FakeClient, ask_email=lambda: FAKE_EMAIL, ask_code=lambda: "123456")
    assert rc == 0
    assert stat.S_IMODE(p.stat().st_mode) == 0o600 and stat.S_IMODE(p.parent.stat().st_mode) == 0o700
    c = FakeClient.instances[0]
    assert (c.requests, c.logins) == (1, 1)
    out = capsys.readouterr()
    assert "123456" not in out.out + out.err


def test_login_failure_saves_nothing_never_retries_and_does_not_echo(tmp_path, monkeypatch, capsys):
    FakeClient.instances.clear()
    p = tmp_path / "st" / "credentials.json"
    monkeypatch.setenv("ROBOROCK_CREDENTIALS_FILE", str(p))
    rc = login_mod.main([], client_factory=lambda e: FakeClient(e, fail=True), ask_email=lambda: FAKE_EMAIL, ask_code=lambda: "654321")
    assert rc == 1 and not p.exists()
    c = FakeClient.instances[0]
    assert (c.requests, c.logins) == (1, 1)
    o = capsys.readouterr()
    assert FAKE_EMAIL not in o.out + o.err and "654321" not in o.out + o.err


def test_login_requires_tty_when_not_injected(monkeypatch, capsys):
    monkeypatch.setattr(sys, "stdin", io.StringIO(""))
    assert login_mod.main([]) == 2


def test_login_uses_getpass_for_code():
    import inspect
    assert "getpass.getpass" in inspect.getsource(login_mod)


def test_sidecar_main_refuses_argv(monkeypatch, capsys):
    from roborock_sidecar import __main__ as m
    monkeypatch.setattr(sys, "argv", ["roborock-sidecar", "--token", "abc"])
    assert m.main() == 2
    assert "abc" not in capsys.readouterr().err


def test_no_argv_secret_options_anywhere():
    import pathlib, re
    src = "".join(p.read_text() for p in pathlib.Path(login_mod.__file__).parent.glob("*.py"))
    assert not re.search(r"argparse|click|add_argument|--password|--token", src)


def test_only_status_and_consumables_traits_used():
    import pathlib
    src = pathlib.Path(login_mod.__file__).with_name("backend.py").read_text()
    for banned in ("command", "map", "send(", "rooms", "camera", "obstacle", "routines"):
        assert banned not in src.replace("Read-only: it refreshes the `status` and `consumables` traits\nand nothing else (no map, no commands, no rooms, no cameras).", "")
