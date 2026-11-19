import hmac
import socket

import pytest

from roborock_sidecar import server
from roborock_sidecar.config import Config, ConfigError, load_config, require_loopback
from roborock_sidecar.server import LoopbackServer, build_server, token_ok
from roborock_sidecar.types import NeedsLogin

from .conftest import TOKEN, get


# ---- bind policy -------------------------------------------------------
@pytest.mark.parametrize("host", ["0.0.0.0", "192.168.1.5", "::", "10.0.0.1", "example.com", "", "127.0.0.1.evil.com"])
def test_non_loopback_bind_refused_by_config(host):
    with pytest.raises(ConfigError):
        require_loopback(host)
    with pytest.raises(ConfigError):
        load_config({"ROBOROCK_SIDECAR_TOKEN": TOKEN, "ROBOROCK_SIDECAR_HOST": host})


def test_non_loopback_bind_refused_by_server_class_itself(service):
    cfg = Config(token=TOKEN, host="0.0.0.0", port=0)
    with pytest.raises(ConfigError):
        build_server(cfg, service)
    with pytest.raises(ConfigError):
        LoopbackServer("0.0.0.0", 0, server.make_handler(service, TOKEN))


def test_loopback_variants_accepted():
    assert require_loopback("127.0.0.1") == "127.0.0.1"
    assert require_loopback("localhost") == "127.0.0.1"
    assert require_loopback("::1") == "::1"


def test_listening_socket_is_loopback(live):
    assert live.startswith("http://127.0.0.1:")


def test_token_minimum_length_and_ttl_floor():
    with pytest.raises(ConfigError):
        load_config({})
    with pytest.raises(ConfigError):
        load_config({"ROBOROCK_SIDECAR_TOKEN": "short"})
    with pytest.raises(ConfigError):
        load_config({"ROBOROCK_SIDECAR_TOKEN": TOKEN, "ROBOROCK_CACHE_TTL_S": "30"})
    assert load_config({"ROBOROCK_SIDECAR_TOKEN": TOKEN}).cache_ttl_s == 60
    assert TOKEN not in repr(load_config({"ROBOROCK_SIDECAR_TOKEN": TOKEN}))  # repr never shows the token


def test_config_error_messages_never_contain_the_token():
    try:
        load_config({"ROBOROCK_SIDECAR_TOKEN": TOKEN, "ROBOROCK_SIDECAR_HOST": "0.0.0.0"})
    except ConfigError as e:
        assert TOKEN not in str(e)


# ---- auth --------------------------------------------------------------
def test_missing_and_wrong_token_give_401(live, backend):
    for tok in (None, "wrong-token-wrong-token", TOKEN[:-1], TOKEN + "x", ""):
        code, body, hdr = get(live, "/status", tok)
        assert code == 401 and body == {"ok": False, "error": "unauthorized"}
        assert hdr.get("WWW-Authenticate") == "Bearer"
    assert backend.status_calls == 0  # unauthenticated requests never reach the library


def test_non_bearer_scheme_is_401(live):
    code, _, _ = get(live, "/status", None, {"Authorization": f"Basic {TOKEN}"})
    assert code == 401


def test_token_in_query_string_is_not_accepted(live):
    code, _, _ = get(live, f"/status?token={TOKEN}", None)
    assert code == 401


def test_constant_time_compare_is_used(monkeypatch):
    calls = []
    real = hmac.compare_digest
    monkeypatch.setattr(server.hmac, "compare_digest", lambda a, b: (calls.append((a, b)), real(a, b))[1])
    assert token_ok(TOKEN, TOKEN) is True
    assert token_ok("x", TOKEN) is False
    assert len(calls) == 2
    assert all(len(a) == len(b) == 32 for a, b in calls)  # fixed-size digests: length cannot leak


def test_no_plain_equality_on_token_in_source():
    import inspect
    src = inspect.getsource(server)
    assert "== token" not in src and "token ==" not in src and "!= token" not in src


# ---- routes ------------------------------------------------------------
def test_health_needs_token_and_does_not_touch_library(live, backend):
    code, body, _ = get(live, "/health")
    assert code == 200 and body["ok"] is True and body["needs_login"] is False and body["credentials_present"] is True
    assert backend.status_calls == 0 and backend.consumable_calls == 0


def test_status_shape_is_strictly_typed(live):
    code, body, hdr = get(live, "/status")
    assert code == 200
    assert hdr["Content-Type"] == "application/json" and hdr["Cache-Control"] == "no-store"
    assert body == {
        "ok": True, "needs_login": False, "stale": False, "age_s": 0,
        "state": "charging", "state_code": 8, "battery": 87, "charging": True,
        "error_code": 0, "clean_area_m2": 12.3, "clean_duration_s": 1800,
    }


def test_consumables_percent_remaining(live):
    code, body, _ = get(live, "/consumables")
    assert code == 200
    assert body["consumables"] == {
        "filter": {"pct_remaining": 100}, "main_brush": {"pct_remaining": 50},
        "side_brush": {"pct_remaining": 0}, "strainer": {"pct_remaining": 50},
    }


def test_unknown_route_404_and_non_get_405(live):
    assert get(live, "/map")[0] == 404
    assert get(live, "/command", TOKEN)[0] == 404
    for m in ("POST", "PUT", "DELETE", "PATCH"):
        code, _, hdr = get(live, "/status", TOKEN, method=m)
        assert code == 405 and hdr["Allow"] == "GET"


def test_foreign_host_header_rejected(live):
    code, _, _ = get(live, "/status", TOKEN, {"Host": "evil.example.com"})
    assert code == 403


def test_unavailable_is_503_without_detail(live, backend):
    backend.raises = RuntimeError("boom 10.1.2.3 someone@example.invalid")
    code, body, _ = get(live, "/status")
    assert code == 503 and body == {"ok": False, "needs_login": False, "error": "unavailable"}
    assert "boom" not in str(body)
