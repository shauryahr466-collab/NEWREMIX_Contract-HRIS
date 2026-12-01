#!/usr/bin/env python3
"""ZKTeco -> HRIS SQLite ingestion bridge for a Windows LAN host.

Design:
- Reads configured ZKTeco devices over TCP/4370.
- Keeps an atomic, durable local delivery queue while the HRIS is unavailable.
- Pushes batches to the HRIS backend over loopback HTTP with a shared token.
- DOES NOT open or write the HRIS Database.db. The HRIS backend is the only
  writer to its SQL.js/SQLite database, avoiding concurrent-file-write hazards.
- The HRIS backend stores accepted raw punches in its one main Database.db.

Install: py -m pip install -r requirements.txt
Run:     py zk_bridge.py
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo

from fastapi import FastAPI, Header, HTTPException
import uvicorn
from zk import ZK

BASE_DIR = Path(__file__).resolve().parent


def load_env_file(path: Path) -> None:
    """Small .env reader; existing process environment takes precedence."""
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key:
            os.environ.setdefault(key, value)


load_env_file(BASE_DIR / ".env")


def env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, str(default))
    try:
        value = int(raw)
    except ValueError as exc:
        raise RuntimeError(f"{name} must be an integer") from exc
    if value < minimum:
        raise RuntimeError(f"{name} must be >= {minimum}")
    return value


HRIS_IMPORT_URL = os.environ.get(
    "HRIS_IMPORT_URL", "http://127.0.0.1:3000/api/biometric/import"
).rstrip("/")
HRIS_DEVICE_STATUS_URL = os.environ.get(
    "HRIS_DEVICE_STATUS_URL", "http://127.0.0.1:3000/api/biometric/device-status"
).rstrip("/")
BRIDGE_SHARED_TOKEN = os.environ.get("BRIDGE_SHARED_TOKEN", "").strip()
POLL_INTERVAL_SECONDS = env_int("POLL_INTERVAL_SECONDS", 30, 5)
OVERLAP_HOURS = env_int("OVERLAP_HOURS", 168, 1)  # Re-scan last 7 days.
BATCH_SIZE = env_int("BATCH_SIZE", 250, 1)
REQUEST_TIMEOUT_SECONDS = env_int("REQUEST_TIMEOUT_SECONDS", 15, 3)
STATUS_PUSH_INTERVAL_SECONDS = env_int("STATUS_PUSH_INTERVAL_SECONDS", 60, 15)
BRIDGE_HOST = os.environ.get("BRIDGE_HOST", "127.0.0.1").strip()
BRIDGE_PORT = env_int("BRIDGE_PORT", 8000, 1)
STATE_FILE = Path(os.environ.get("STATE_FILE", str(BASE_DIR / "data" / "bridge_state.json")))
DEVICE_CONFIG = Path(os.environ.get("DEVICE_CONFIG", str(BASE_DIR / "devices.json")))
TIME_ZONE = ZoneInfo("Asia/Kathmandu")

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s [ZK-BRIDGE] %(message)s",
)
log = logging.getLogger("zk_bridge")

state_lock = threading.RLock()
poll_lock = threading.Lock()
stop_event = threading.Event()
state: Dict[str, Any] = {
    "version": 1,
    "pending": [],
    "seen": {},
    "devices": {},
    "last_push_time": "",
    "last_push_error": "",
}


def load_devices() -> List[Dict[str, Any]]:
    if not DEVICE_CONFIG.exists():
        raise RuntimeError(
            f"Device configuration not found: {DEVICE_CONFIG}. Copy devices.example.json to devices.json."
        )
    try:
        devices = json.loads(DEVICE_CONFIG.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Invalid JSON in {DEVICE_CONFIG}: {exc}") from exc
    if not isinstance(devices, list) or not devices:
        raise RuntimeError("devices.json must contain a non-empty JSON array")

    required = ("device_name", "sn", "device_ip")
    seen_sns = set()
    for item in devices:
        if not isinstance(item, dict) or any(not str(item.get(k, "")).strip() for k in required):
            raise RuntimeError("Each device must have device_name, sn, and device_ip")
        item["sn"] = str(item["sn"]).strip()
        if item["sn"] in seen_sns:
            raise RuntimeError(f"Duplicate configured device serial: {item['sn']}")
        seen_sns.add(item["sn"])
        item["device_ip"] = str(item["device_ip"]).strip()
        item["port"] = int(item.get("port", 4370))
        item["model"] = str(item.get("model", "Unknown"))
    return devices


DEVICES = load_devices()


def _save_state_locked() -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    temp_path = STATE_FILE.with_suffix(STATE_FILE.suffix + ".tmp")
    data = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    with open(temp_path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp_path, STATE_FILE)


def save_state() -> None:
    with state_lock:
        _save_state_locked()


def load_state() -> None:
    global state
    if not STATE_FILE.exists():
        return
    try:
        loaded = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        if not isinstance(loaded, dict) or loaded.get("version") != 1:
            raise ValueError("Unsupported bridge state file version")
        loaded.setdefault("pending", [])
        loaded.setdefault("seen", {})
        loaded.setdefault("devices", {})
        loaded.setdefault("last_push_time", "")
        loaded.setdefault("last_push_error", "")
        if not isinstance(loaded["pending"], list) or not isinstance(loaded["seen"], dict):
            raise ValueError("Invalid pending/seen state format")
        state = loaded
    except (json.JSONDecodeError, OSError, ValueError) as exc:
        # Never silently overwrite a broken queue: stop startup and let an admin
        # restore the backup rather than risk losing untransmitted punches.
        raise RuntimeError(f"Cannot safely read {STATE_FILE}: {exc}") from exc


def format_device_timestamp(raw_value: Any) -> Optional[str]:
    """Return Nepal wall-clock time as YYYY-MM-DD HH:MM:SS.

    ZKTeco records are commonly naive local datetimes. Naive values are treated
    as device-local Nepal time. Aware values are converted to Asia/Kathmandu.
    The HRIS database should retain this value as Nepal-local time, not append
    an incorrect +05:30 offset.
    """
    if not isinstance(raw_value, datetime):
        try:
            raw_value = datetime.fromisoformat(str(raw_value).strip())
        except (TypeError, ValueError):
            return None
    if raw_value.tzinfo is not None:
        raw_value = raw_value.astimezone(TIME_ZONE).replace(tzinfo=None)
    return raw_value.strftime("%Y-%m-%d %H:%M:%S")


def make_event_id(sn: str, user_id: str, timestamp: str, punch_type: int, status: int) -> str:
    raw = f"{sn}|{user_id}|{timestamp}|{punch_type}|{status}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def get_device_state(sn: str) -> Dict[str, Any]:
    with state_lock:
        return dict(state["devices"].get(sn, {}))


def poll_single_device(device: Dict[str, Any]) -> Dict[str, Any]:
    sn = device["sn"]  # configured serial is the stable identity in HRIS
    now_str = datetime.now(TIME_ZONE).strftime("%Y-%m-%d %H:%M:%S")
    previous = get_device_state(sn)
    last_timestamp = str(previous.get("last_timestamp") or "")
    latest_seen = last_timestamp
    inserted_to_queue = 0

    zk = ZK(
        device["device_ip"],
        port=device["port"],
        timeout=10,
        password=int(device.get("password", 0)),
        force_udp=False,
        ommit_ping=False,
    )
    connection = None
    try:
        connection = zk.connect()
        # Do not disable the terminal during normal polling. Staff must be able
        # to continue punching while the bridge reads attendance records.
        try:
            actual_sn = str(connection.get_serialnumber() or "").strip()
        except Exception:
            actual_sn = ""

        records = connection.get_attendance() or []
        cutoff = None
        if last_timestamp:
            try:
                cutoff = datetime.strptime(last_timestamp, "%Y-%m-%d %H:%M:%S") - timedelta(hours=OVERLAP_HOURS)
            except ValueError:
                cutoff = None

        new_pending: List[Dict[str, Any]] = []
        new_seen: Dict[str, str] = {}
        with state_lock:
            known_event_ids = set(state["seen"])
            known_event_ids.update(p.get("event_id") for p in state["pending"])
        for record in records:
            user_id = str(getattr(record, "user_id", "") or "").strip()
            timestamp = format_device_timestamp(getattr(record, "timestamp", None))
            if not user_id or not timestamp:
                continue
            try:
                ts_dt = datetime.strptime(timestamp, "%Y-%m-%d %H:%M:%S")
            except ValueError:
                continue
            if timestamp > latest_seen:
                latest_seen = timestamp
            if cutoff is not None and ts_dt < cutoff:
                continue

            punch_type = int(getattr(record, "punch", 0) or 0)
            raw_status = getattr(record, "status", 1)
            status_value = int(1 if raw_status is None else raw_status)
            event_id = make_event_id(sn, user_id, timestamp, punch_type, status_value)
            new_seen[event_id] = timestamp
            payload = {
                "event_id": event_id,
                "device_sn": sn,
                "device_name": device["device_name"],
                "device_ip": device["device_ip"],
                "biometric_user_id": user_id,
                "timestamp": timestamp,
                "punch_type": punch_type,
                "status": status_value,
                "timezone": "Asia/Kathmandu",
            }
            if event_id not in known_event_ids:
                new_pending.append(payload)
                known_event_ids.add(event_id)

        with state_lock:
            state["pending"].extend(new_pending)
            state["seen"].update(new_seen)
            # Keep the de-duplication cache bounded to the overlap period plus
            # any still-pending event. The HRIS table also has a UNIQUE event_id.
            min_keep = datetime.strptime(latest_seen, "%Y-%m-%d %H:%M:%S") - timedelta(hours=OVERLAP_HOURS) if latest_seen else None
            pending_ids = {p.get("event_id") for p in state["pending"]}
            if min_keep:
                state["seen"] = {
                    key: value for key, value in state["seen"].items()
                    if key in pending_ids or _timestamp_at_or_after(value, min_keep)
                }
            state["devices"][sn] = {
                "device_name": device["device_name"],
                "device_ip": device["device_ip"],
                "port": device["port"],
                "model": device["model"],
                "actual_serial": actual_sn,
                "last_timestamp": max(last_timestamp, latest_seen),
                "last_punch_timestamp": latest_seen,
                "last_sync_time": now_str,
                "status": "Online",
                "last_error": "",
                "records_read_last_poll": len(records),
                "new_records_queued_last_poll": len(new_pending),
            }
            _save_state_locked()

        if actual_sn and actual_sn != sn:
            log.warning("Configured serial %s differs from device serial %s at %s; configured serial retained as canonical ID", sn, actual_sn, device["device_ip"])
        log.info("%s (%s): online; scanned=%s; newly queued=%s", device["device_name"], device["device_ip"], len(records), len(new_pending))
        return {"sn": sn, "device_name": device["device_name"], "online": True, "scanned": len(records), "queued": len(new_pending)}

    except Exception as exc:
        error_message = str(exc)[:500]
        with state_lock:
            state["devices"][sn] = {
                **previous,
                "device_name": device["device_name"],
                "device_ip": device["device_ip"],
                "port": device["port"],
                "model": device["model"],
                "last_sync_time": now_str,
                "status": "Offline",
                "last_error": error_message,
            }
            _save_state_locked()
        log.warning("Could not read %s (%s): %s", device["device_name"], device["device_ip"], error_message)
        return {"sn": sn, "device_name": device["device_name"], "online": False, "error": error_message, "queued": 0}

    finally:
        if connection is not None:
            try:
                connection.disconnect()
            except Exception:
                pass


def _timestamp_at_or_after(value: str, cutoff: datetime) -> bool:
    try:
        return datetime.strptime(value, "%Y-%m-%d %H:%M:%S") >= cutoff
    except ValueError:
        return False


def poll_all_devices_once() -> List[Dict[str, Any]]:
    if not poll_lock.acquire(blocking=False):
        return []
    try:
        return [poll_single_device(device) for device in DEVICES]
    finally:
        poll_lock.release()


def post_batch_to_hris(batch: List[Dict[str, Any]]) -> Tuple[bool, str, Dict[str, Any]]:
    if not BRIDGE_SHARED_TOKEN:
        return False, "BRIDGE_SHARED_TOKEN is not configured", {}
    body = json.dumps({"source": "zkteco_bridge", "records": batch}).encode("utf-8")
    request = urllib.request.Request(
        HRIS_IMPORT_URL,
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-Bridge-Token": BRIDGE_SHARED_TOKEN,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            result = json.loads(response.read().decode("utf-8") or "{}")
            if response.status not in (200, 201) or result.get("success") is not True:
                return False, f"HRIS rejected batch: HTTP {response.status}", result
            return True, "", result
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:500]
        return False, f"HRIS HTTP {exc.code}: {detail}", {}
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        return False, f"HRIS connection/response error: {exc}", {}


def flush_pending_once() -> Dict[str, Any]:
    with state_lock:
        batch = list(state["pending"][:BATCH_SIZE])
    if not batch:
        return {"sent": 0, "pending": 0, "ok": True}

    success, error, response = post_batch_to_hris(batch)
    now_str = datetime.now(TIME_ZONE).strftime("%Y-%m-%d %H:%M:%S")
    with state_lock:
        if success:
            sent_ids = {item["event_id"] for item in batch}
            state["pending"] = [p for p in state["pending"] if p.get("event_id") not in sent_ids]
            state["last_push_time"] = now_str
            state["last_push_error"] = ""
            _save_state_locked()
            log.info("Sent %s punch(es) to HRIS; HRIS response=%s", len(batch), response)
            return {"sent": len(batch), "pending": len(state["pending"]), "ok": True, "hris": response}
        state["last_push_error"] = error
        _save_state_locked()
        log.warning("Could not deliver %s punch(es); queue retained. %s", len(batch), error)
        return {"sent": 0, "pending": len(state["pending"]), "ok": False, "error": error}


def post_device_status_to_hris() -> Tuple[bool, str]:
    if not BRIDGE_SHARED_TOKEN:
        return False, "BRIDGE_SHARED_TOKEN is not configured"
    with state_lock:
        payload = {
            "devices": [
                {
                    "sn": d["sn"],
                    "device_name": d["device_name"],
                    "device_ip": d["device_ip"],
                    "port": d["port"],
                    "model": d["model"],
                    **state["devices"].get(d["sn"], {}),
                }
                for d in DEVICES
            ],
            "pending_punches": len(state["pending"]),
            "last_push_time": state.get("last_push_time", ""),
            "last_push_error": state.get("last_push_error", ""),
        }
    request = urllib.request.Request(
        HRIS_DEVICE_STATUS_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "X-Bridge-Token": BRIDGE_SHARED_TOKEN},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            result = json.loads(response.read().decode("utf-8") or "{}")
            if response.status in (200, 201) and result.get("success") is True:
                return True, ""
            return False, f"HRIS device-status endpoint returned HTTP {response.status}"
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        return False, f"HRIS status HTTP {exc.code}: {detail}"
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        return False, f"HRIS status connection error: {exc}"


def worker_loop() -> None:
    log.info("Bridge worker started. Devices=%s; polling every %ss", len(DEVICES), POLL_INTERVAL_SECONDS)
    last_status_push = 0.0
    while not stop_event.is_set():
        try:
            poll_all_devices_once()
            # Drain queue in batches. Continue only while the HRIS accepts data.
            while not stop_event.is_set():
                result = flush_pending_once()
                if not result.get("ok") or result.get("sent", 0) == 0:
                    break
            now_mono = time.monotonic()
            if now_mono - last_status_push >= STATUS_PUSH_INTERVAL_SECONDS:
                status_ok, status_error = post_device_status_to_hris()
                if status_ok:
                    last_status_push = now_mono
                else:
                    log.debug("Could not publish device status to HRIS: %s", status_error)
        except Exception:
            log.exception("Unexpected bridge polling cycle error")
        stop_event.wait(POLL_INTERVAL_SECONDS)


app = FastAPI(title="ZKTeco Attendance Bridge", version="2.0.0")


def verify_bridge_token(value: Optional[str]) -> None:
    if not BRIDGE_SHARED_TOKEN or value != BRIDGE_SHARED_TOKEN:
        raise HTTPException(status_code=401, detail="Unauthorized")


@app.on_event("startup")
def on_startup() -> None:
    load_state()
    thread = threading.Thread(target=worker_loop, name="zk-bridge-worker", daemon=True)
    thread.start()


@app.on_event("shutdown")
def on_shutdown() -> None:
    stop_event.set()


@app.get("/health")
def health() -> Dict[str, Any]:
    with state_lock:
        return {
            "status": "ok",
            "service": "zkteco-attendance-bridge",
            "devices_configured": len(DEVICES),
            "pending_punches": len(state["pending"]),
            "poll_interval_seconds": POLL_INTERVAL_SECONDS,
            "hris_import_url": HRIS_IMPORT_URL,
            "state_file": str(STATE_FILE.resolve()),
        }


@app.get("/api/status")
def bridge_status(x_bridge_token: Optional[str] = Header(default=None, alias="X-Bridge-Token")) -> Dict[str, Any]:
    verify_bridge_token(x_bridge_token)
    with state_lock:
        return {
            "success": True,
            "devices": [
                {
                    "sn": d["sn"],
                    "device_name": d["device_name"],
                    "device_ip": d["device_ip"],
                    "port": d["port"],
                    "model": d["model"],
                    **state["devices"].get(d["sn"], {"status": "Waiting for first poll"}),
                }
                for d in DEVICES
            ],
            "pending_punches": len(state["pending"]),
            "last_push_time": state.get("last_push_time", ""),
            "last_push_error": state.get("last_push_error", ""),
        }


@app.post("/api/sync-now")
def sync_now(x_bridge_token: Optional[str] = Header(default=None, alias="X-Bridge-Token")) -> Dict[str, Any]:
    verify_bridge_token(x_bridge_token)
    poll_results = poll_all_devices_once()
    push_result = flush_pending_once()
    status_ok, status_error = post_device_status_to_hris()
    with state_lock:
        pending = len(state["pending"])
    return {"success": True, "poll_results": poll_results, "push_result": push_result, "device_status_published": status_ok, "device_status_error": status_error, "pending_punches": pending}


if __name__ == "__main__":
    if not BRIDGE_SHARED_TOKEN:
        raise SystemExit("Set BRIDGE_SHARED_TOKEN in .env before starting the bridge")
    log.info("Starting bridge on http://%s:%s", BRIDGE_HOST, BRIDGE_PORT)
    log.info("HRIS import endpoint: %s", HRIS_IMPORT_URL)
    uvicorn.run(app, host=BRIDGE_HOST, port=BRIDGE_PORT, log_level="info")
