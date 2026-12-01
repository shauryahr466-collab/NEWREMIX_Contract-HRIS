import { Database } from 'sql.js';
import { saveSqliteDb } from './sqliteDb.js';

export function ensureBiometricSchema(db: Database) {
  db.run(`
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
  `);
}

export function readBiometricDeviceStatus(db: Database): any[] {
  try {
    const res = db.exec('SELECT * FROM biometric_devices');
    if (res.length > 0 && res[0].values.length > 0) {
      const cols = res[0].columns;
      return res[0].values.map(row => {
        const obj: any = {};
        cols.forEach((c, idx) => { obj[c] = row[idx]; });
        return obj;
      });
    }
  } catch {}
  return [];
}

export function readBiometricPunches(db: Database, afterId = 0, limit = 1000): any[] {
  try {
    const res = db.exec(
      'SELECT id, event_id, device_sn, device_name, device_ip, biometric_user_id, punch_timestamp, punch_type, verify_status, timezone, received_at FROM biometric_punches WHERE id > ? ORDER BY id ASC LIMIT ?',
      [afterId, limit]
    );
    if (res.length > 0 && res[0].values.length > 0) {
      const cols = res[0].columns;
      return res[0].values.map(row => {
        const obj: any = {};
        cols.forEach((c, idx) => { obj[c] = row[idx]; });
        return obj;
      });
    }
  } catch {}
  return [];
}

export function createBiometricImportHandler(options: {
  db: Database;
  persistDatabase: () => void;
  sharedToken: string;
}) {
  return async (req: any, res: any) => {
    try {
      const token = req.headers['x-bridge-token'] || req.headers['authorization'];
      if (options.sharedToken && token !== options.sharedToken) {
        return res.status(401).json({ success: false, error: 'Unauthorized bridge token' });
      }

      const { records, source } = req.body || {};
      if (!Array.isArray(records)) {
        return res.status(400).json({ success: false, error: 'Invalid records array' });
      }

      const now = new Date().toISOString();
      let importedCount = 0;
      let duplicateCount = 0;

      options.db.run('BEGIN TRANSACTION');
      const stmt = options.db.prepare(`
        INSERT OR IGNORE INTO biometric_punches (
          event_id, device_sn, device_name, device_ip, biometric_user_id,
          punch_timestamp, punch_type, verify_status, timezone, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const punchLogsStmt = options.db.prepare(`
        INSERT OR IGNORE INTO punch_logs (
          id, device_id, device_name, device_ip, employee_no, employee_id,
          employee_name, department, punch_datetime, verify_code, work_code,
          in_out_mode, direction, source, mapping_status, raw_data, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const rec of records) {
        const eventId = String(rec.event_id || '').trim();
        const deviceSn = String(rec.device_sn || '').trim();
        const deviceName = String(rec.device_name || 'Terminal').trim();
        const deviceIp = String(rec.device_ip || '').trim();
        const bioUserId = String(rec.biometric_user_id || '').trim();
        const timestamp = String(rec.timestamp || '').trim().replace(' ', 'T');
        const punchType = Number(rec.punch_type ?? 0) || 0;
        const verifyStatus = Number(rec.status ?? rec.verify_status ?? 1) || 1;
        const tz = String(rec.timezone || 'Asia/Kathmandu');

        if (!eventId || !deviceSn || !bioUserId || !timestamp) {
          continue;
        }

        try {
          stmt.run([
            eventId,
            deviceSn,
            deviceName,
            deviceIp,
            bioUserId,
            timestamp,
            punchType,
            verifyStatus,
            tz,
            now
          ]);

          if (options.db.getRowsModified() > 0) {
            importedCount++;

            const punchId = `bio_${eventId.slice(0, 16)}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const cleanDt = timestamp.replace(' ', 'T');
            punchLogsStmt.run([
              punchId,
              deviceSn,
              deviceName,
              deviceIp,
              bioUserId,
              '',
              '',
              '',
              cleanDt,
              verifyStatus,
              0,
              punchType,
              'AUTO',
              String(source || 'zkteco_bridge'),
              'unmapped',
              JSON.stringify(rec),
              now
            ]);
          } else {
            duplicateCount++;
          }
        } catch {
          duplicateCount++;
        }
      }

      stmt.free();
      punchLogsStmt.free();
      options.db.run('COMMIT');
      options.persistDatabase();

      return res.json({
        success: true,
        imported: importedCount,
        duplicates: duplicateCount,
        total_received: records.length,
        timestamp: now
      });
    } catch (err: any) {
      try { options.db.run('ROLLBACK'); } catch {}
      return res.status(500).json({ success: false, error: err?.message || 'Import failed' });
    }
  };
}

export function createBiometricDeviceStatusHandler(options: {
  db: Database;
  persistDatabase: () => void;
  sharedToken: string;
}) {
  return async (req: any, res: any) => {
    try {
      const token = req.headers['x-bridge-token'] || req.headers['authorization'];
      if (options.sharedToken && token !== options.sharedToken) {
        return res.status(401).json({ success: false, error: 'Unauthorized bridge token' });
      }

      const { devices } = req.body || {};
      if (!Array.isArray(devices)) {
        return res.status(400).json({ success: false, error: 'Invalid devices array' });
      }

      const now = new Date().toISOString();
      options.db.run('BEGIN TRANSACTION');
      const stmt = options.db.prepare(`
        INSERT INTO biometric_devices (
          device_sn, device_name, device_ip, port, model, actual_serial,
          last_timestamp, last_punch_timestamp, last_sync_time, status,
          last_error, records_read_last_poll, new_records_queued_last_poll, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_sn) DO UPDATE SET
          device_name = excluded.device_name,
          device_ip = excluded.device_ip,
          port = excluded.port,
          model = excluded.model,
          actual_serial = excluded.actual_serial,
          last_timestamp = excluded.last_timestamp,
          last_punch_timestamp = excluded.last_punch_timestamp,
          last_sync_time = excluded.last_sync_time,
          status = excluded.status,
          last_error = excluded.last_error,
          records_read_last_poll = excluded.records_read_last_poll,
          new_records_queued_last_poll = excluded.new_records_queued_last_poll,
          updated_at = excluded.updated_at
      `);

      for (const d of devices) {
        const sn = String(d.sn || '').trim();
        if (!sn) continue;
        stmt.run([
          sn,
          String(d.device_name || sn),
          String(d.device_ip || ''),
          Number(d.port || 4370),
          String(d.model || ''),
          String(d.actual_serial || ''),
          String(d.last_timestamp || ''),
          String(d.last_punch_timestamp || ''),
          String(d.last_sync_time || ''),
          String(d.status || 'Offline'),
          String(d.last_error || ''),
          Number(d.records_read_last_poll || 0),
          Number(d.new_records_queued_last_poll || 0),
          now
        ]);
      }

      stmt.free();
      options.db.run('COMMIT');
      options.persistDatabase();

      return res.json({ success: true, updated_devices: devices.length, timestamp: now });
    } catch (err: any) {
      try { options.db.run('ROLLBACK'); } catch {}
      return res.status(500).json({ success: false, error: err?.message || 'Device status update failed' });
    }
  };
}
