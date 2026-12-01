-- Execute through the existing HRIS SQL.js database instance during startup.
-- Do not run this using a separate Python sqlite3 connection to Database.db.
CREATE TABLE IF NOT EXISTS biometric_punches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  device_sn TEXT NOT NULL,
  device_name TEXT NOT NULL,
  device_ip TEXT NOT NULL,
  biometric_user_id TEXT NOT NULL,
  punch_timestamp TEXT NOT NULL,
  punch_type INTEGER NOT NULL DEFAULT 0,
  verify_status INTEGER NOT NULL DEFAULT 1,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kathmandu',
  received_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_biometric_punch_identity
  ON biometric_punches(device_sn, biometric_user_id, punch_timestamp, punch_type, verify_status);
CREATE INDEX IF NOT EXISTS ix_biometric_punch_device_time
  ON biometric_punches(device_sn, punch_timestamp);
CREATE INDEX IF NOT EXISTS ix_biometric_punch_user_time
  ON biometric_punches(biometric_user_id, punch_timestamp);
CREATE TABLE IF NOT EXISTS biometric_devices (
  device_sn TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  device_ip TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 4370,
  model TEXT NOT NULL DEFAULT '',
  actual_serial TEXT NOT NULL DEFAULT '',
  last_timestamp TEXT NOT NULL DEFAULT '',
  last_punch_timestamp TEXT NOT NULL DEFAULT '',
  last_sync_time TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Waiting for first poll',
  last_error TEXT NOT NULL DEFAULT '',
  records_read_last_poll INTEGER NOT NULL DEFAULT 0,
  new_records_queued_last_poll INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
