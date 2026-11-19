"""The only module that imports python-roborock. Read-only: it refreshes the `status` and `consumables` traits
and nothing else (no map, no commands, no rooms, no cameras)."""

from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Any

from .redact import register_secret
from .store import CredentialsError, load_credentials
from .types import BackendError, NeedsLogin, RawConsumables, RawStatus

log = logging.getLogger("roborock_sidecar.backend")
CALL_TIMEOUT_S = 25.0
_NAME_RE = re.compile(r"[^a-z0-9_]")


def _clean_name(name: object) -> str:
    return _NAME_RE.sub("", str(name).lower())[:40] or "unknown"


def _int(v: Any, default: int = 0) -> int:
    if isinstance(v, bool):
        return int(v)
    if hasattr(v, "value") and isinstance(v.value, int):  # library enums
        return v.value
    return v if isinstance(v, int) else default


class LibraryBackend:
    def __init__(self, credentials_file: Path) -> None:
        self._path = credentials_file
        self._manager: Any = None
        self._device: Any = None
        self._unauthorized = False

    async def _connect(self) -> Any:
        if self._device is not None:
            return self._device
        try:
            creds = load_credentials(self._path)
        except CredentialsError:
            raise NeedsLogin from None
        # Imported lazily so the sidecar's tests and `--help` never need the library.
        from roborock.data import UserData
        from roborock.devices.device_manager import UserParams, create_device_manager
        from roborock.exceptions import RoborockInvalidCredentials

        email = creds["email"]
        register_secret(email)
        for key in ("token", "rruid"):
            register_secret(str(creds["user_data"].get(key) or ""))
        try:
            user_data = UserData.from_dict(creds["user_data"])
            if user_data is None:
                raise NeedsLogin
            self._unauthorized = False
            self._manager = await create_device_manager(
                UserParams(username=email, user_data=user_data),
                mqtt_session_unauthorized_hook=self._on_unauthorized,
            )
            devices = await self._manager.get_devices()
        except RoborockInvalidCredentials:
            await self._drop()
            raise NeedsLogin from None
        except NeedsLogin:
            raise
        except Exception:
            await self._drop()
            raise BackendError from None
        for d in devices:
            register_secret(getattr(d, "duid", None))
            if getattr(d, "v1_properties", None) is not None:
                self._device = d
                return d
        await self._drop()
        raise BackendError  # no supported V1 vacuum on the account (B01/A01 are out of scope for v1)

    def _on_unauthorized(self) -> None:
        self._unauthorized = True

    async def _drop(self) -> None:
        m, self._manager, self._device = self._manager, None, None
        if m is not None:
            try:
                await m.close()
            except Exception:  # best effort
                log.debug("close failed")

    async def _refresh(self, trait_name: str) -> Any:
        from roborock.exceptions import RoborockInvalidCredentials

        dev = await self._connect()
        try:
            trait = getattr(dev.v1_properties, trait_name)
            await trait.refresh()
        except RoborockInvalidCredentials:
            await self._drop()
            raise NeedsLogin from None
        except Exception:
            await self._drop()
            raise BackendError from None
        if self._unauthorized:
            await self._drop()
            raise NeedsLogin
        return trait

    async def fetch_status(self) -> RawStatus:
        s = await self._refresh("status")
        state = getattr(s, "state", None)
        area = getattr(s, "square_meter_clean_area", None)
        charge = getattr(s, "charge_status", None)
        battery = _int(getattr(s, "battery", None), -1)
        if battery < 0:
            raise BackendError
        return RawStatus(
            state=_clean_name(getattr(state, "name", state)) if state is not None else "unknown",
            state_code=_int(state, -1),
            battery=min(100, battery),
            charging=bool(getattr(s, "is_battery_charging", False)) or _int(charge, 0) == 1,
            error_code=_int(getattr(s, "error_code", None), 0),
            clean_area_m2=float(area) if isinstance(area, (int, float)) else 0.0,
            clean_duration_s=_int(getattr(s, "clean_time", None), 0),
        )

    async def fetch_consumables(self) -> RawConsumables:
        c = await self._refresh("consumables")
        names = {
            "main_brush": "main_brush_work_time", "side_brush": "side_brush_work_time",
            "filter": "filter_work_time", "sensor": "sensor_dirty_time",
            "strainer": "strainer_work_times", "cleaning_brush": "cleaning_brush_work_times",
        }
        out = {k: v for k, attr in names.items() if isinstance(v := getattr(c, attr, None), int) and not isinstance(v, bool)}
        return RawConsumables(work=out)

    async def reset(self) -> None:
        await self._drop()

    async def close(self) -> None:
        await self._drop()
