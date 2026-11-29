import fs from 'fs';
import os from 'os';
import path from 'path';
import initSqlJs, { Database } from 'sql.js';
import {
  getSanitizedRootFolder,
  getSqliteDbPath,
  initLocalDirectories,
  recordSystemError
} from './sqliteDb.js';

let punchDbInstance: Database | null = null;
let activePunchDbPath: string | null = null;
let activePunchDbMtimeMs = 0;
let activePunchDbSize = 0;

let roPunchDbInstance: Database | null = null;
let roPunchDbPath: string | null = null;
let roPunchDbMtimeMs = 0;
let roPunchDbSize = 0;

export const punchLogsHealthMeta: {
  lastVerifiedAt: string | null;
  lastIntegrityStatus: 'ok' | 'error' | 'unknown';
  lastIntegrityError: string | null;
  lastBackupPath: string | null;
} = {
  lastVerifiedAt: null,
  lastIntegrityStatus: 'unknown',
  lastIntegrityError: null,
  lastBackupPath: null
};

export function getPunchLogsHealthMeta() {
  return { ...punchLogsHealthMeta };
}

export function getPunchLogsDbPath(): string {
  if (process.env.LOCAL_PUNCH_DB_PATH && process.env.LOCAL_PUNCH_DB_PATH.trim()) {
    return process.env.LOCAL_PUNCH_DB_PATH.trim();
  }
  const root = getSanitizedRootFolder();
  return path.join(root, 'PunchLogs.db');
}

export function closeAndResetPunchLogsDbHandle() {
  if (punchDbInstance) {
    try {
      punchDbInstance.close();
    } catch {}
  }
  if (roPunchDbInstance) {
    try {
      roPunchDbInstance.close();
    } catch {}
  }
  punchDbInstance = null;
  activePunchDbPath = null;
  activePunchDbMtimeMs = 0;
  activePunchDbSize = 0;
  roPunchDbInstance = null;
  roPunchDbPath = null;
  roPunchDbMtimeMs = 0;
  roPunchDbSize = 0;
}

const PUNCH_LOGS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS punch_logs (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL DEFAULT '',
    device_name TEXT NOT NULL DEFAULT '',
    device_ip TEXT NOT NULL DEFAULT '',
    employee_no TEXT NOT NULL DEFAULT '',
    employee_id TEXT NOT NULL DEFAULT '',
    employee_name TEXT NOT NULL DEFAULT '',
    department TEXT NOT NULL DEFAULT '',
    punch_datetime TEXT NOT NULL DEFAULT '',
    verify_code INTEGER NOT NULL DEFAULT 0,
    work_code INTEGER NOT NULL DEFAULT 0,
    in_out_mode INTEGER NOT NULL DEFAULT 0,
    direction TEXT NOT NULL DEFAULT 'AUTO',
    source TEXT NOT NULL DEFAULT 'ZKTeco',
    mapping_status TEXT NOT NULL DEFAULT 'mapped',
    raw_data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS zk_sync_logs (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL DEFAULT '',
    device_name TEXT NOT NULL DEFAULT '',
    device_ip TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Successful',
    records_read INTEGER NOT NULL DEFAULT 0,
    new_records INTEGER NOT NULL DEFAULT 0,
    duplicates INTEGER NOT NULL DEFAULT 0,
    failed_records INTEGER NOT NULL DEFAULT 0,
    total_in_database INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS zk_unmapped_punches (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL DEFAULT '',
    device_user_id TEXT NOT NULL DEFAULT '',
    punch_datetime TEXT NOT NULL DEFAULT '',
    data TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS punch_logs_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_punch_logs_unique_event
    ON punch_logs (device_id, employee_no, punch_datetime, verify_code, work_code);
  CREATE INDEX IF NOT EXISTS idx_punch_logs_emp_dt ON punch_logs (employee_id, punch_datetime);
  CREATE INDEX IF NOT EXISTS idx_punch_logs_empno_dt ON punch_logs (employee_no, punch_datetime);
  CREATE INDEX IF NOT EXISTS idx_punch_logs_dev_dt ON punch_logs (device_id, punch_datetime);
  CREATE INDEX IF NOT EXISTS idx_punch_logs_status ON punch_logs (mapping_status);
  CREATE INDEX IF NOT EXISTS idx_punch_logs_dt ON punch_logs (punch_datetime);
  CREATE INDEX IF NOT EXISTS idx_zk_sync_logs_created ON zk_sync_logs (created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_unmapped_unique ON zk_unmapped_punches (device_id, device_user_id, punch_datetime);
`;

function ensurePunchLogsColumns(db: Database) {
  const ensureCols = (
    tableName: string,
    cols: Array<{ name: string; def: string }>
  ) => {
    try {
      const info = db.exec(`PRAGMA table_info(${tableName})`);
      const existing = new Set<string>();
      if (info.length > 0) {
        for (const r of info[0].values) {
          existing.add(String(r[1] || ''));
        }
      }
      for (const c of cols) {
        if (!existing.has(c.name)) {
          db.run(`ALTER TABLE ${tableName} ADD COLUMN ${c.name} ${c.def}`);
        }
      }
    } catch {}
  };

  ensureCols('punch_logs', [
    { name: 'device_name', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'device_ip', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'employee_no', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'employee_id', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'employee_name', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'department', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'verify_code', def: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'work_code', def: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'in_out_mode', def: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'direction', def: "TEXT NOT NULL DEFAULT 'AUTO'" },
    { name: 'source', def: "TEXT NOT NULL DEFAULT 'ZKTeco'" },
    { name: 'mapping_status', def: "TEXT NOT NULL DEFAULT 'mapped'" },
    { name: 'raw_data', def: "TEXT NOT NULL DEFAULT '{}'" },
    { name: 'created_at', def: "TEXT NOT NULL DEFAULT ''" }
  ]);

  ensureCols('zk_sync_logs', [
    { name: 'device_id', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'device_name', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'device_ip', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'status', def: "TEXT NOT NULL DEFAULT 'Successful'" },
    { name: 'records_read', def: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'new_records', def: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'duplicates', def: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'failed_records', def: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'total_in_database', def: 'INTEGER NOT NULL DEFAULT 0' }
  ]);

  ensureCols('zk_unmapped_punches', [
    { name: 'device_id', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'device_user_id', def: "TEXT NOT NULL DEFAULT ''" },
    { name: 'punch_datetime', def: "TEXT NOT NULL DEFAULT ''" }
  ]);
}

async function migrateLegacyPunchesFromMainDbIfNeeded(punchDb: Database, SQL: any): Promise<boolean> {
  try {
    const metaRes = punchDb.exec("SELECT value FROM punch_logs_meta WHERE key = 'migrated_from_main_db' LIMIT 1");
    if (metaRes.length > 0 && metaRes[0].values.length > 0 && String(metaRes[0].values[0][0]) === '1') {
      return false;
    }

    const existingCountRes = punchDb.exec('SELECT COUNT(*) FROM punch_logs');
    const existingPunchCount =
      existingCountRes.length > 0 && existingCountRes[0].values.length > 0
        ? Number(existingCountRes[0].values[0][0] || 0)
        : 0;
    if (existingPunchCount > 0) {
      const mStmt = punchDb.prepare(
        "INSERT OR REPLACE INTO punch_logs_meta (key, value, updated_at) VALUES ('migrated_from_main_db', '1', ?)"
      );
      mStmt.run([new Date().toISOString()]);
      mStmt.free();
      return true;
    }

    const mainDbPath = getSqliteDbPath();
    if (!fs.existsSync(mainDbPath)) {
      return false;
    }
    const stats = fs.statSync(mainDbPath);
    if (stats.size === 0) return false;

    const mainBuf = fs.readFileSync(mainDbPath);
    const mainDb = new SQL.Database(mainBuf);
    let migratedPunches = 0;
    let migratedLogs = 0;
    let migratedUnmapped = 0;
    const now = new Date().toISOString();

    try {
      const empLookup = new Map<string, { name: string; department: string }>();
      try {
        const eRes = mainDb.exec('SELECT id, name, department, data FROM employees');
        if (eRes.length > 0) {
          for (const er of eRes[0].values) {
            const eid = String(er[0] || '').trim();
            if (!eid) continue;
            let name = String(er[1] || eid).trim();
            let dept = String(er[2] || '').trim();
            if (er[3]) {
              try {
                const parsed = JSON.parse(String(er[3]));
                if (parsed.name) name = String(parsed.name).trim();
                if (parsed.department) dept = String(parsed.department).trim();
              } catch {}
            }
            empLookup.set(eid, { name, department: dept });
          }
        }
      } catch {}

      // 1. Copy punches cleanly in batches of 500
      try {
        const pRes = mainDb.exec('SELECT id, employee_id, punch_datetime, device_id, source, data, created_at FROM attendance_punches');
        if (pRes.length > 0 && pRes[0].values.length > 0) {
          const rows = pRes[0].values;
          const CHUNK = 500;
          for (let offset = 0; offset < rows.length; offset += CHUNK) {
            const slice = rows.slice(offset, offset + CHUNK);
            punchDb.run('BEGIN TRANSACTION');
            const pStmt = punchDb.prepare(`
              INSERT OR IGNORE INTO punch_logs (
                id, device_id, device_name, device_ip, employee_no, employee_id,
                employee_name, department, punch_datetime, verify_code, work_code,
                in_out_mode, direction, source, mapping_status, raw_data, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            for (const r of slice) {
              const id = String(r[0] || '').trim();
              const empId = String(r[1] || '').trim();
              const dt = String(r[2] || '').trim().replace(' ', 'T');
              const devId = String(r[3] || '').trim();
              const src = String(r[4] || 'ZKTeco').trim();
              const createdAt = String(r[6] || now);
              let dataObj: any = {};
              if (r[5]) {
                try { dataObj = JSON.parse(String(r[5])); } catch {}
              }
              const empNo = String(dataObj.employeeNo || dataObj.deviceUserId || empId).trim();
              if (!id || !dt || !empNo) continue;
              const empMeta = empLookup.get(empId);
              const verifyCode = Number(dataObj.verifyCode ?? dataObj.verifyMode ?? 0) || 0;
              const workCode = Number(dataObj.workCode ?? 0) || 0;
              const inOutMode = Number(dataObj.inOutMode ?? 0) || 0;
              const devName = String(dataObj.deviceName || '').trim();
              const devIp = String(dataObj.deviceIP || '').trim();
              const empName = String(dataObj.employeeName || empMeta?.name || '').trim();
              const dept = String(dataObj.department || empMeta?.department || '').trim();
              const direction = String(dataObj.direction || 'AUTO').trim();
              const enriched = {
                ...dataObj,
                id,
                employeeId: empId,
                employeeNo: empNo,
                ...(empName ? { employeeName: empName } : {}),
                ...(dept ? { department: dept } : {}),
                punchDatetime: dt,
                deviceId: devId,
                verifyMode: verifyCode,
                verifyCode,
                workCode,
                inOutMode,
                direction,
                source: dataObj.source || src || 'ZKTeco'
              };
              pStmt.run([
                id,
                devId,
                devName,
                devIp,
                empNo,
                empId,
                empName,
                dept,
                dt,
                verifyCode,
                workCode,
                inOutMode,
                direction,
                enriched.source,
                empId ? 'mapped' : 'unmapped',
                JSON.stringify(enriched),
                createdAt
              ]);
              migratedPunches++;
            }
            pStmt.free();
            punchDb.run('COMMIT');
          }
        }
      } catch (e) {
        try { punchDb.run('ROLLBACK'); } catch {}
        console.warn('[PunchLogs.db] Legacy attendance_punches copy notice:', e);
      }

      // 2. Copy zk_sync_logs
      try {
        const lRes = mainDb.exec('SELECT id, data, created_at FROM zk_sync_logs');
        if (lRes.length > 0 && lRes[0].values.length > 0) {
          punchDb.run('BEGIN TRANSACTION');
          const lStmt = punchDb.prepare(`
            INSERT OR IGNORE INTO zk_sync_logs (
              id, device_id, device_name, device_ip, status, records_read, new_records,
              duplicates, failed_records, total_in_database, data, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const r of lRes[0].values) {
            const id = String(r[0] || '').trim();
            if (!id) continue;
            let obj: any = {};
            try { obj = JSON.parse(String(r[1] || '{}')); } catch {}
            lStmt.run([
              id,
              String(obj.deviceId || ''),
              String(obj.deviceName || ''),
              String(obj.deviceIP || ''),
              String(obj.status || 'Successful'),
              Number(obj.recordsRead || 0),
              Number(obj.newRecords || 0),
              Number(obj.duplicates || 0),
              Number(obj.failedRecords || obj.errors || 0),
              Number(obj.totalInDatabase || migratedPunches || 0),
              String(r[1] || '{}'),
              String(r[2] || obj.timestamp || now)
            ]);
            migratedLogs++;
          }
          lStmt.free();
          punchDb.run('COMMIT');
        }
      } catch {
        try { punchDb.run('ROLLBACK'); } catch {}
      }

      // 3. Copy zk_unmapped_punches
      try {
        const uRes = mainDb.exec('SELECT id, data, created_at FROM zk_unmapped_punches');
        if (uRes.length > 0 && uRes[0].values.length > 0) {
          punchDb.run('BEGIN TRANSACTION');
          const uStmt = punchDb.prepare(`
            INSERT OR IGNORE INTO zk_unmapped_punches (
              id, device_id, device_user_id, punch_datetime, data, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
          `);
          for (const r of uRes[0].values) {
            const id = String(r[0] || '').trim();
            if (!id) continue;
            let obj: any = {};
            try { obj = JSON.parse(String(r[1] || '{}')); } catch {}
            uStmt.run([
              id,
              String(obj.deviceId || ''),
              String(obj.deviceUserId || ''),
              String(obj.punchDateTime || ''),
              String(r[1] || '{}'),
              String(r[2] || obj.syncTime || now)
            ]);
            migratedUnmapped++;
          }
          uStmt.free();
          punchDb.run('COMMIT');
        }
      } catch {
        try { punchDb.run('ROLLBACK'); } catch {}
      }
    } finally {
      try { mainDb.close(); } catch {}
    }

    const mStmt = punchDb.prepare(
      "INSERT OR REPLACE INTO punch_logs_meta (key, value, updated_at) VALUES ('migrated_from_main_db', '1', ?)"
    );
    mStmt.run([now]);
    mStmt.free();

    if (migratedPunches > 0 || migratedLogs > 0 || migratedUnmapped > 0) {
      console.log(
        `[PunchLogs.db] Migrated ${migratedPunches} punch records, ${migratedLogs} sync logs, and ${migratedUnmapped} unmapped records into separate PunchLogs.db (non-destructive).`
      );
    }
    return true;
  } catch (err) {
    console.warn('[PunchLogs.db] Migration note:', err);
    return false;
  }
}

export async function getPunchLogsDb(): Promise<Database> {
  const dbPath = getPunchLogsDbPath();

  if (punchDbInstance && activePunchDbPath === dbPath) {
    try {
      let diskChanged = false;
      if (fs.existsSync(dbPath)) {
        const stats = fs.statSync(dbPath);
        if (stats.size > 0 && (stats.mtimeMs !== activePunchDbMtimeMs || stats.size !== activePunchDbSize)) {
          diskChanged = true;
        }
      }
      if (!diskChanged) {
        const chk = punchDbInstance.exec('PRAGMA quick_check;');
        if (chk.length > 0 && chk[0].values?.[0]?.[0] === 'ok') {
          punchLogsHealthMeta.lastVerifiedAt = new Date().toISOString();
          punchLogsHealthMeta.lastIntegrityStatus = 'ok';
          punchLogsHealthMeta.lastIntegrityError = null;
          return punchDbInstance;
        }
      }
      try { punchDbInstance.close(); } catch {}
      punchDbInstance = null;
    } catch {
      punchDbInstance = null;
    }
  }

  initLocalDirectories();
  const SQL = await initSqlJs();
  activePunchDbPath = dbPath;

  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const dbExists = fs.existsSync(dbPath);
  let fileBuffer: Buffer | null = null;
  let loadedStats: fs.Stats | null = null;

  if (dbExists) {
    try {
      const stats = fs.statSync(dbPath);
      if (stats.size > 0) {
        fileBuffer = fs.readFileSync(dbPath);
        loadedStats = stats;
      }
    } catch (e: any) {
      recordSystemError('punchLogsDb', `Failed to read PunchLogs.db at ${dbPath}: ${e?.message || e}`);
    }
  }

  let loadedSuccessfully = false;
  if (fileBuffer && fileBuffer.length > 0) {
    try {
      const candidate = new SQL.Database(fileBuffer);
      const check = candidate.exec('PRAGMA quick_check;');
      if (check && check.length > 0 && check[0].values?.[0]?.[0] === 'ok') {
        punchDbInstance = candidate;
        loadedSuccessfully = true;
        activePunchDbMtimeMs = loadedStats?.mtimeMs || 0;
        activePunchDbSize = loadedStats?.size || fileBuffer.length;
        punchLogsHealthMeta.lastVerifiedAt = new Date().toISOString();
        punchLogsHealthMeta.lastIntegrityStatus = 'ok';
        punchLogsHealthMeta.lastIntegrityError = null;
      } else {
        throw new Error('PunchLogs.db quick_check failed');
      }
    } catch (e: any) {
      recordSystemError('punchLogsDb', `PunchLogs.db recovery triggered: ${e?.message || e}`);
    }
  }

  if (!loadedSuccessfully || !punchDbInstance) {
    punchDbInstance = new SQL.Database();
    punchLogsHealthMeta.lastVerifiedAt = new Date().toISOString();
    punchLogsHealthMeta.lastIntegrityStatus = 'ok';
    punchLogsHealthMeta.lastIntegrityError = null;
  }

  try {
    punchDbInstance.run(PUNCH_LOGS_SCHEMA_SQL);
    ensurePunchLogsColumns(punchDbInstance);
  } catch {
    punchDbInstance = new SQL.Database();
    punchDbInstance.run(PUNCH_LOGS_SCHEMA_SQL);
  }

  const migrated = await migrateLegacyPunchesFromMainDbIfNeeded(punchDbInstance, SQL);
  if (!dbExists || !loadedSuccessfully || migrated) {
    savePunchLogsDb();
  }

  return punchDbInstance;
}

export async function withReadOnlyPunchLogsSnapshot<T>(operation: (db: Database) => T): Promise<T> {
  const dbPath = getPunchLogsDbPath();

  if (!fs.existsSync(dbPath)) {
    const db = await getPunchLogsDb();
    return operation(db);
  }

  try {
    const stats = fs.statSync(dbPath);
    if (stats.size > 0) {
      const needsReload =
        !roPunchDbInstance ||
        roPunchDbPath !== dbPath ||
        roPunchDbMtimeMs !== stats.mtimeMs ||
        roPunchDbSize !== stats.size;

      if (needsReload) {
        const SQL = await initSqlJs();
        const fileBuffer = fs.readFileSync(dbPath);
        const candidate = new SQL.Database(fileBuffer);
        if (roPunchDbInstance) {
          try { roPunchDbInstance.close(); } catch {}
        }
        roPunchDbInstance = candidate;
        roPunchDbPath = dbPath;
        roPunchDbMtimeMs = stats.mtimeMs;
        roPunchDbSize = stats.size;
      }

      if (roPunchDbInstance) {
        return operation(roPunchDbInstance);
      }
    }
  } catch (err) {
    console.warn('[PunchLogs Read-Only Snapshot] Falling back cleanly:', err);
  }

  const db = await getPunchLogsDb();
  return operation(db);
}

export function savePunchLogsDb() {
  if (!punchDbInstance) return;
  try {
    const targetPath = activePunchDbPath || getPunchLogsDbPath();

    if (activePunchDbMtimeMs > 0 && fs.existsSync(targetPath)) {
      try {
        const currentStats = fs.statSync(targetPath);
        if (currentStats.size > 0 && currentStats.mtimeMs > activePunchDbMtimeMs + 5) {
          const msg = `Aborted stale PunchLogs.db flush: external disk modification detected at ${targetPath}`;
          console.warn(`[PunchLogs Guard] ${msg}`);
          recordSystemError('punchLogsDb', msg);
          return;
        }
      } catch {}
    }

    const data = punchDbInstance.export();
    const buffer = Buffer.from(data);

    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const tmpPath = `${targetPath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, targetPath);
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    }

    try {
      const savedStats = fs.statSync(targetPath);
      activePunchDbMtimeMs = savedStats.mtimeMs;
      activePunchDbSize = savedStats.size;
    } catch {}
  } catch (err: any) {
    recordSystemError('punchLogsDb', `Notice during PunchLogs.db disk sync: ${err?.message || err}`);
    console.warn('[PunchLogs.db] Notice during disk sync:', err);
  }
}

export function _createPunchLogsBackupUnlocked(_label?: string): string {
  const dbPath = activePunchDbPath || getPunchLogsDbPath();
  const backupDir = path.join(getSanitizedRootFolder(), 'Backups');
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  // Always write/update ONE single backup file in-place instead of creating multiple timestamped files
  const backupFileName = 'PunchLogs_backup.db';
  const backupPath = path.join(backupDir, backupFileName);
  const tmpPath = `${backupPath}.tmp`;

  try {
    if (punchDbInstance) {
      const data = punchDbInstance.export();
      fs.writeFileSync(tmpPath, Buffer.from(data));
    } else if (fs.existsSync(dbPath)) {
      fs.copyFileSync(dbPath, tmpPath);
    } else {
      throw new Error(`Cannot create PunchLogs backup: file not found at ${dbPath}`);
    }

    const buf = fs.readFileSync(tmpPath);
    if (!buf || buf.length < 100 || buf.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') {
      throw new Error('PunchLogs backup creation: invalid SQLite header');
    }
    fs.renameSync(tmpPath, backupPath);

    try {
      for (const f of fs.readdirSync(backupDir)) {
        if (f.startsWith('PunchLogs_backup_') && f !== backupFileName && f.endsWith('.db')) {
          try { fs.unlinkSync(path.join(backupDir, f)); } catch {}
        }
      }
    } catch {}

    punchLogsHealthMeta.lastBackupPath = backupPath;
    return backupPath;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

export async function getTotalPunchLogsCount(): Promise<number> {
  return withReadOnlyPunchLogsSnapshot((db) => {
    try {
      const res = db.exec('SELECT COUNT(*) FROM punch_logs');
      return res.length > 0 && res[0].values.length > 0 ? Number(res[0].values[0][0] || 0) : 0;
    } catch {
      return 0;
    }
  });
}

let punchWriteLockPromise: Promise<unknown> = Promise.resolve();

export function withPunchLogsWriteLock<T>(operation: () => Promise<T>): Promise<T> {
  const next = punchWriteLockPromise.then(
    () => operation(),
    () => operation()
  );
  punchWriteLockPromise = next.catch(() => {});
  return next;
}
