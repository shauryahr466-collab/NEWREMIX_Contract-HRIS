#!/usr/bin/env python3
"""
ZKTeco Live Incremental Sync Bridge (zk_bridge.py)
--------------------------------------------------
Polls configured ZKTeco biometric terminals (MB2000/ID & MB2000 on port 4370)
every 10 seconds in a background thread, stores deduplicated punches in SQLite
with WAL mode (zk_attendance.db), and exposes incremental REST endpoints for
the HRIS web application.

Install dependencies:
    pip install fastapi uvicorn pyzk

Run bridge server (localhost:3000; suitable as a Caddy upstream):
    python zk_bridge.py
"""

from __future__ import annotations

import os
import sqlite3
import threading
import time
from datetime import datetime
from typing import Any, Dict, List, Optional

import uvicorn
from fastapi import FastAPI, Query
from fastapi.middleware.cors import CORSMiddleware
from zk import ZK

DB_PATH = os.environ.get("ZK_BRIDGE_DB_PATH", "zk_attendance.db")
POLL_INTERVAL_SECONDS = int(os.environ.get("ZK_BRIDGE_POLL_SECONDS", "10"))
# Bind to localhost so the bridge is accessed locally or through Caddy.
# Caddy (running on this same PC) can reverse-proxy to http://127.0.0.1:3000.
BRIDGE_HOST = os.environ.get("ZK_BRIDGE_HOST", "127.0.0.1")
BRIDGE_PORT = int(os.environ.get("ZK_BRIDGE_PORT", "3000"))

DEVICES: List[Dict[str, Any]] = [
    {
        "device_name": "Time Office 2",
        "sn": "BRC7233360063",
        "device_ip": "192.168.117.204",
        "port": 4370,
        "model": "MB2000/ID",
    },
    {
        "device_name": "Time Office 1",
        "sn": "BRC7233360027",
        "device_ip": "192.168.117.201",
        "port": 4370,
        "model": "MB2000/ID",
    },
    {
        "device_name": "ISTS Office",
        "sn": "MFP3241900135",
        "device_ip": "192.168.13.103",
        "port": 4370,
        "model": "MB2000",
    },
]

db_lock = threading.Lock()
poll_lock = threading.Lock()
stop_event = threading.Event()


def get_db_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, timeout=15.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA busy_timeout=10000;")
    return conn


def init_db() -> None:
    with db_lock:
        conn = get_db_connection()
        try:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS sync_state (
                    sn TEXT PRIMARY KEY,
                    device_name TEXT NOT NULL,
                    device_ip TEXT NOT NULL,
                    port INTEGER NOT NULL DEFAULT 4370,
                    model TEXT NOT NULL,
                    last_timestamp TEXT NOT NULL DEFAULT '',
                    last_punch_timestamp TEXT NOT NULL DEFAULT '',
                    last_sync_time TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'Offline',
                    last_error TEXT NOT NULL DEFAULT '',
                    total_punches INTEGER NOT NULL DEFAULT 0
                );
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS attendance_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    sn TEXT NOT NULL,
                    device_name TEXT NOT NULL,
                    device_ip TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    timestamp TEXT NOT NULL,
                    punch_type INTEGER NOT NULL DEFAULT 0,
                    status INTEGER NOT NULL DEFAULT 1,
                    synced_at TEXT NOT NULL,
                    UNIQUE(sn, user_id, timestamp)
                );
                """
            )
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_attendance_logs_sn_ts ON attendance_logs(sn, timestamp);"
            )

            for dev in DEVICES:
                conn.execute(
                    """
                    INSERT INTO sync_state (sn, device_name, device_ip, port, model)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(sn) DO UPDATE SET
                        device_name=excluded.device_name,
                        device_ip=excluded.device_ip,
                        port=excluded.port,
                        model=excluded.model;
                    """,
                    (dev["sn"], dev["device_name"], dev["device_ip"], dev["port"], dev["model"]),
                )
            conn.commit()
        finally:
            conn.close()


def format_ts(raw_ts: Any) -> Optional[str]:
    if isinstance(raw_ts, datetime):
        return raw_ts.strftime("%Y-%m-%d %H:%M:%S")
    text = str(raw_ts or "").strip()
    if not text:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(text[:19], fmt).strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue
    return None


def poll_single_device(dev: Dict[str, Any]) -> Dict[str, Any]:
    sn = dev["sn"]
    device_name = dev["device_name"]
    device_ip = dev["device_ip"]
    port = int(dev.get("port", 4370))
    now_str = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    with db_lock:
        conn = get_db_connection()
        try:
            row = conn.execute(
                "SELECT last_timestamp, last_punch_timestamp, total_punches FROM sync_state WHERE sn = ?",
                (sn,),
            ).fetchone()
            last_timestamp = str(row["last_timestamp"]) if row and row["last_timestamp"] else ""
            prev_last_punch = str(row["last_punch_timestamp"]) if row and row["last_punch_timestamp"] else ""
        finally:
            conn.close()

    zk = ZK(device_ip, port=port, timeout=6, password=0, force_udp=False, ommit_ping=False)
    zk_conn = None
    inserted = 0
    max_ts = last_timestamp
    latest_punch_seen = prev_last_punch

    try:
        zk_conn = zk.connect()
        # Keep terminal usable on factory floor; read attendance logs incrementally
        try:
            zk_conn.disable_device()
        except Exception:
            pass

        try:
            device_sn = str(zk_conn.get_serialnumber() or "").strip()
            effective_sn = device_sn if device_sn else sn
        except Exception:
            effective_sn = sn

        records = zk_conn.get_attendance() or []
        new_rows = []

        for rec in records:
            user_id = str(getattr(rec, "user_id", "") or "").strip()
            ts_str = format_ts(getattr(rec, "timestamp", None))
            if not user_id or not ts_str:
                continue

            if not latest_punch_seen or ts_str > latest_punch_seen:
                latest_punch_seen = ts_str

            if last_timestamp and ts_str <= last_timestamp:
                continue

            punch_type = int(getattr(rec, "punch", 0) or 0)
            status_val = int(getattr(rec, "status", 1) or 1)
            new_rows.append(
                (effective_sn, device_name, device_ip, user_id, ts_str, punch_type, status_val, now_str)
            )
            if not max_ts or ts_str > max_ts:
                max_ts = ts_str

        with db_lock:
            conn = get_db_connection()
            try:
                if new_rows:
                    conn.executemany(
                        """
                        INSERT OR IGNORE INTO attendance_logs
                            (sn, device_name, device_ip, user_id, timestamp, punch_type, status, synced_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        new_rows,
                    )
                    inserted = conn.total_changes
                cnt_row = conn.execute(
                    "SELECT COUNT(*) AS cnt, MAX(timestamp) AS max_ts FROM attendance_logs WHERE sn = ? OR device_ip = ?",
                    (sn, device_ip),
                ).fetchone()
                total_for_dev = int(cnt_row["cnt"]) if cnt_row else 0
                db_max_ts = str(cnt_row["max_ts"] or "") if cnt_row else ""
                final_last_ts = max(max_ts or "", db_max_ts)
                final_last_punch = max(latest_punch_seen or "", db_max_ts)

                conn.execute(
                    """
                    UPDATE sync_state
                    SET last_timestamp = ?,
                        last_punch_timestamp = ?,
                        last_sync_time = ?,
                        status = 'Online',
                        last_error = '',
                        total_punches = ?
                    WHERE sn = ?
                    """,
                    (final_last_ts, final_last_punch, now_str, total_for_dev, sn),
                )
                conn.commit()
            finally:
                conn.close()

        return {"sn": sn, "device_name": device_name, "online": True, "inserted": inserted}

    except Exception as exc:
        err_msg = str(exc)[:300]
        with db_lock:
            conn = get_db_connection()
            try:
                conn.execute(
                    """
                    UPDATE sync_state
                    SET last_sync_time = ?,
                        status = 'Offline',
                        last_error = ?
                    WHERE sn = ?
                    """,
                    (now_str, err_msg, sn),
                )
                conn.commit()
            finally:
                conn.close()
        return {"sn": sn, "device_name": device_name, "online": False, "error": err_msg, "inserted": 0}

    finally:
        if zk_conn is not None:
            try:
                zk_conn.enable_device()
            except Exception:
                pass
            try:
                zk_conn.disconnect()
            except Exception:
                pass


def poll_all_devices_once() -> List[Dict[str, Any]]:
    if not poll_lock.acquire(blocking=False):
        return []
    try:
        results = []
        for dev in DEVICES:
            results.append(poll_single_device(dev))
        return results
    finally:
        poll_lock.release()


def background_poll_loop() -> None:
    while not stop_event.is_set():
        try:
            poll_all_devices_once()
        except Exception as exc:
            print(f"[ZK Bridge] Poll cycle warning: {exc}")
        stop_event.wait(POLL_INTERVAL_SECONDS)


app = FastAPI(title="ZKTeco Live Attendance Sync Bridge", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


@app.on_event("startup")
def on_startup() -> None:
    init_db()
    worker = threading.Thread(target=background_poll_loop, name="zk-poller", daemon=True)
    worker.start()


@app.on_event("shutdown")
def on_shutdown() -> None:
    stop_event.set()


@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "status": "ok",
        "db": os.path.abspath(DB_PATH),
        "wal_mode": True,
        "poll_interval_seconds": POLL_INTERVAL_SECONDS,
        "devices_configured": len(DEVICES),
    }


@app.get("/api/attendance/new")
def get_new_attendance(
    after_id: int = Query(default=0, ge=0),
    limit: int = Query(default=1000, ge=1, le=5000),
) -> Dict[str, Any]:
    with db_lock:
        conn = get_db_connection()
        try:
            rows = conn.execute(
                """
                SELECT id, sn, device_name, device_ip, user_id, timestamp, punch_type, status, synced_at
                FROM attendance_logs
                WHERE id > ?
                ORDER BY id ASC
                LIMIT ?
                """,
                (after_id, limit),
            ).fetchall()
            records = [
                {
                    "id": int(r["id"]),
                    "sn": str(r["sn"]),
                    "device_name": str(r["device_name"]),
                    "device_ip": str(r["device_ip"]),
                    "user_id": str(r["user_id"]),
                    "timestamp": str(r["timestamp"]),
                    "punch_type": int(r["punch_type"]),
                    "status": int(r["status"]),
                    "synced_at": str(r["synced_at"]),
                }
                for r in rows
            ]
            last_id = records[-1]["id"] if records else after_id
            total_row = conn.execute("SELECT COUNT(*) AS cnt FROM attendance_logs").fetchone()
            total_logs = int(total_row["cnt"]) if total_row else 0
            return {
                "success": True,
                "after_id": after_id,
                "last_id": last_id,
                "count": len(records),
                "total_logs": total_logs,
                "records": records,
            }
        finally:
            conn.close()


@app.get("/api/devices/status")
def get_devices_status() -> Dict[str, Any]:
    with db_lock:
        conn = get_db_connection()
        try:
            rows = conn.execute(
                """
                SELECT sn, device_name, device_ip, port, model,
                       last_timestamp, last_punch_timestamp, last_sync_time,
                       status, last_error, total_punches
                FROM sync_state
                """
            ).fetchall()
            by_sn = {str(r["sn"]): dict(r) for r in rows}

            ordered_devices = []
            for dev in DEVICES:
                st = by_sn.get(dev["sn"], {})
                status_text = str(st.get("status") or "Offline")
                ordered_devices.append(
                    {
                        "sn": dev["sn"],
                        "device_name": dev["device_name"],
                        "device_ip": dev["device_ip"],
                        "port": dev["port"],
                        "model": dev["model"],
                        "last_punch_timestamp": st.get("last_punch_timestamp") or st.get("last_timestamp") or None,
                        "last_sync_time": st.get("last_sync_time") or None,
                        "status": status_text,
                        "online": status_text.lower() == "online",
                        "last_error": st.get("last_error") or "",
                        "total_punches": int(st.get("total_punches") or 0),
                    }
                )

            agg = conn.execute(
                "SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM attendance_logs"
            ).fetchone()
            return {
                "success": True,
                "devices": ordered_devices,
                "total_logs": int(agg["cnt"]) if agg else 0,
                "max_id": int(agg["max_id"]) if agg else 0,
                "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            }
        finally:
            conn.close()


@app.post("/api/devices/sync-now")
def trigger_sync_now() -> Dict[str, Any]:
    results = poll_all_devices_once()
    status_payload = get_devices_status()
    return {
        "success": True,
        "poll_results": results,
        **status_payload,
    }


if __name__ == "__main__":
    print(f"Starting ZKTeco Live Attendance Sync Bridge on http://{BRIDGE_HOST}:{BRIDGE_PORT}")
    print(f"SQLite Database (WAL mode): {os.path.abspath(DB_PATH)}")
    uvicorn.run(app, host=BRIDGE_HOST, port=BRIDGE_PORT)
