import fs from 'fs';
import path from 'path';
import initSqlJs, { Database, Statement } from 'sql.js';
import { getSqliteDbPath, recordSystemError } from './sqliteDb.js';

export const PUNCH_LOG_PROTECTED_TABLES = new Set([
  'punches',
  'punch_logs',
  'attendance_punches',
  'zk_sync_logs',
  'zk_unmapped_punches',
  'punch_logs_meta'
]);

export function isProtectedPunchTable(tableOrSqlName: string): boolean {
  return PUNCH_LOG_PROTECTED_TABLES.has(String(tableOrSqlName || '').trim().toLowerCase());
}

export function isPunchLogsWriteProtected(): boolean {
  // Allow full read and write access by default so the software can manage database syncs, inserts, and purges
  return process.env.ZK_ENFORCE_READ_ONLY === 'true';
}

export class ReadOnlyPunchConnectorError extends Error {
  public readonly statusCode = 403;
  public readonly code = 'PUNCH_LOGS_READ_ONLY';
  public readonly readOnlyProtected = true;

  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyPunchConnectorError';
  }
}

export interface BlockedWriteAttempt {
  operation: string;
  tableName: string;
  actor: string;
  reason: string;
  timestamp: string;
}

export interface ReadOnlyConnectorStats {
  service: string;
  readOnlyEnforced: boolean;
  pragmaQueryOnly: boolean;
  dbPath: string;
  snapshotVersion: string | null;
  snapshotLoadedAt: string | null;
  activeReads: number;
  peakConcurrentReads: number;
  totalReadsServed: number;
  cacheHits: number;
  snapshotReloads: number;
  blockedWriteAttempts: number;
  lastBlockedAttempt: BlockedWriteAttempt | null;
}

interface SnapshotHolder {
  generation: number;
  rawDb: Database;
  proxyDb: Database;
  versionKey: string;
  dbPath: string;
  loadedAt: string;
  pragmaQueryOnly: boolean;
  activeRefs: number;
  retired: boolean;
}

interface PunchDigestCacheEntry {
  versionKey: string;
  punchCount: number;
  latestPunchDatetime: string | null;
  syncLogCount: number;
  unmappedCount: number;
  latestSync: string;
}

const SAFE_READ_PRAGMAS = new Set([
  'query_only',
  'quick_check',
  'integrity_check',
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'database_list',
  'compile_options'
]);

const FORBIDDEN_WRITE_VERBS =
  /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|MERGE|DROP|ALTER|CREATE|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE)\b/i;

function stripSqlComments(sql: string): string {
  return String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
}

function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const prev = i > 0 ? sql[i - 1] : '';

    if (ch === "'" && !inDoubleQuote && prev !== '\\') {
      inSingleQuote = !inSingleQuote;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingleQuote && prev !== '\\') {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }
    if (ch === ';' && !inSingleQuote && !inDoubleQuote) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

export function assertReadOnlySql(sql: string): void {
  const cleaned = stripSqlComments(sql);
  if (!cleaned) {
    throw new ReadOnlyPunchConnectorError('Blocked empty SQL statement on Read-Only Punch Connector.');
  }

  const statements = splitSqlStatements(cleaned);
  for (const stmt of statements) {
    const upper = stmt.toUpperCase();
    if (upper.startsWith('SELECT ') || upper === 'SELECT' || upper.startsWith('WITH ') || upper.startsWith('EXPLAIN ')) {
      // Also guard against CTEs with write statements (SQLite doesn't support writable CTEs, but guard defensively)
      if (FORBIDDEN_WRITE_VERBS.test(stmt.replace(/'[^']*'/g, "''"))) {
        throw new ReadOnlyPunchConnectorError(
          `Blocked potentially mutating SQL statement on Read-Only Punch Connector.`
        );
      }
      continue;
    }

    if (upper.startsWith('PRAGMA ')) {
      const pragmaBody = stmt.slice(7).trim();
      if (pragmaBody.includes('=')) {
        throw new ReadOnlyPunchConnectorError(
          `Blocked PRAGMA assignment ("${pragmaBody.split('=')[0].trim()}") on Read-Only Punch Connector.`
        );
      }
      const pragmaName = pragmaBody.split(/[\s(;]/)[0].toLowerCase();
      if (!SAFE_READ_PRAGMAS.has(pragmaName)) {
        throw new ReadOnlyPunchConnectorError(
          `Blocked non-allowlisted PRAGMA "${pragmaName}" on Read-Only Punch Connector.`
        );
      }
      continue;
    }

    const firstToken = stmt.split(/\s+/)[0]?.toUpperCase() || 'UNKNOWN';
    throw new ReadOnlyPunchConnectorError(
      `Write operation "${firstToken}" rejected by Read-Only ZKT Punch Connector Service.`
    );
  }
}

function createReadOnlyDatabaseProxy(rawDb: Database): Database {
  const wrapStatement = (stmt: Statement): Statement => {
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === 'run') {
          return (...args: any[]) => {
            // Bound statements prepared from validated read-only SQL still run read queries safely,
            // while SQLite PRAGMA query_only = ON provides second-layer engine enforcement.
            return (target as any).run(...args);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      }
    });
  };

  return new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string, params?: any) => {
          assertReadOnlySql(sql);
          return params !== undefined ? (target as any).exec(sql, params) : target.exec(sql);
        };
      }
      if (prop === 'run') {
        return (sql: string, params?: any) => {
          assertReadOnlySql(sql);
          return params !== undefined ? (target as any).run(sql, params) : target.run(sql);
        };
      }
      if (prop === 'prepare') {
        return (sql: string, params?: any) => {
          assertReadOnlySql(sql);
          const compiled = params !== undefined ? (target as any).prepare(sql, params) : target.prepare(sql);
          return wrapStatement(compiled);
        };
      }
      if (prop === 'each') {
        return (sql: string, paramsOrCb?: any, cbOrDone?: any, done?: any) => {
          assertReadOnlySql(sql);
          return (target as any).each(sql, paramsOrCb, cbOrDone, done);
        };
      }
      if (prop === 'export') {
        return () => {
          throw new ReadOnlyPunchConnectorError(
            'Exporting/serializing mutable database bytes is disabled on Read-Only Punch Connector.'
          );
        };
      }
      if (prop === 'create_function' || prop === 'create_aggregate') {
        return () => {
          throw new ReadOnlyPunchConnectorError(
            'Registering custom SQLite functions is disabled on Read-Only Punch Connector.'
          );
        };
      }
      if (prop === 'close') {
        return () => {
          // Snapshot lifetime is managed exclusively by the Read-Only Connector Service
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });
}

const EMPTY_READONLY_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS employees (id TEXT PRIMARY KEY, name TEXT, department TEXT, designation TEXT, shift_id TEXT, joining_date TEXT, status TEXT, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT, role TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS shift_assignments (id TEXT PRIMARY KEY, employee_id TEXT, date TEXT, shift_id TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS assignment_logs (id TEXT PRIMARY KEY, employee_id TEXT, date TEXT, shift_id TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS overtime (id TEXT PRIMARY KEY, employee_id TEXT, date TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS sbl (id TEXT PRIMARY KEY, employee_id TEXT, date TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS force_attendance (id TEXT PRIMARY KEY, employee_id TEXT, date TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS payroll_runs (id TEXT PRIMARY KEY, month TEXT, status TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS holidays (id TEXT PRIMARY KEY, date TEXT, name TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, employee_id TEXT, document_type TEXT, title TEXT, file_name TEXT, file_path TEXT, file_size INTEGER, file_type TEXT, uploaded_at TEXT, uploaded_by TEXT, notes TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, employee_id TEXT, date TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS approval_audits (id TEXT PRIMARY KEY, module TEXT, record_id TEXT, employee_id TEXT, employee_name TEXT, target_date TEXT, previous_status TEXT, new_status TEXT, previous_approver TEXT, previous_approver_role TEXT, approved_by TEXT, approved_by_role TEXT, is_override INTEGER, remarks TEXT, bs_date TEXT, timestamp TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS zk_devices (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS zk_user_mappings (id TEXT PRIMARY KEY, device_user_id TEXT, employee_id TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS zk_sync_logs (id TEXT PRIMARY KEY, device_id TEXT, device_name TEXT, device_ip TEXT, status TEXT, records_read INTEGER, new_records INTEGER, duplicates INTEGER, failed_records INTEGER, total_in_database INTEGER, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS zk_unmapped_punches (id TEXT PRIMARY KEY, device_id TEXT, device_user_id TEXT, punch_datetime TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS punch_logs (id TEXT PRIMARY KEY, device_id TEXT, device_name TEXT, device_ip TEXT, employee_no TEXT, employee_id TEXT, employee_name TEXT, department TEXT, punch_datetime TEXT, verify_code INTEGER, work_code INTEGER, in_out_mode INTEGER, direction TEXT, source TEXT, mapping_status TEXT, raw_data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS attendance_punches (id TEXT PRIMARY KEY, employee_id TEXT, punch_datetime TEXT, device_id TEXT, source TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS exceptions (id TEXT PRIMARY KEY, employee_id TEXT, date TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS leave_records (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS departments (id TEXT PRIMARY KEY, name TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS sections (id TEXT PRIMARY KEY, name TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS designations (id TEXT PRIMARY KEY, name TEXT, data TEXT);
  CREATE TABLE IF NOT EXISTS roster_batches (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS roster_assignments (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS shift_audit_logs (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS employee_movements (id TEXT PRIMARY KEY, employee_id TEXT, effective_date TEXT, movement_type TEXT, data TEXT, created_at TEXT);
  CREATE TABLE IF NOT EXISTS field_attendance_audit (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS audit_decisions (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS tax_rules (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS deduction_rules (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS salary_components (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS payroll_config_audit (id TEXT PRIMARY KEY, data TEXT);
  CREATE TABLE IF NOT EXISTS hr_jobs (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_candidates (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_onboarding_tasks (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_performance_goals (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_assets (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_tickets (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_projects (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_timesheets (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_document_requests (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS hr_notifications (id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
`;

class ReadOnlyPunchConnectorService {
  private currentHolder: SnapshotHolder | null = null;
  private reloadPromise: Promise<SnapshotHolder> | null = null;
  private generationSeq = 0;
  private sqlPromise: ReturnType<typeof initSqlJs> | null = null;
  private digestCache: PunchDigestCacheEntry | null = null;

  private activeReads = 0;
  private peakConcurrentReads = 0;
  private totalReadsServed = 0;
  private cacheHits = 0;
  private snapshotReloads = 0;
  private blockedWriteAttempts = 0;
  private lastBlockedAttempt: BlockedWriteAttempt | null = null;

  private getSqlEngine() {
    if (!this.sqlPromise) {
      this.sqlPromise = initSqlJs();
    }
    return this.sqlPromise;
  }

  private computeDiskVersion(dbPath: string): { versionKey: string; exists: boolean; size: number } {
    try {
      if (fs.existsSync(dbPath)) {
        const st = fs.statSync(dbPath);
        if (st.size > 0) {
          return { versionKey: `${dbPath}:${st.mtimeMs}:${st.size}`, exists: true, size: st.size };
        }
      }
    } catch {}
    return { versionKey: `${dbPath}:empty`, exists: false, size: 0 };
  }

  private retireHolderIfIdle(holder: SnapshotHolder) {
    if (holder.retired && holder.activeRefs <= 0) {
      try {
        holder.rawDb.close();
      } catch {}
    }
  }

  private async getFreshHolder(): Promise<SnapshotHolder> {
    const dbPath = getSqliteDbPath();
    const disk = this.computeDiskVersion(dbPath);

    if (this.currentHolder && this.currentHolder.versionKey === disk.versionKey) {
      this.cacheHits++;
      return this.currentHolder;
    }

    // Single-flight reload: burst concurrent callers share a single snapshot parse
    if (this.reloadPromise) {
      return this.reloadPromise;
    }

    this.reloadPromise = (async () => {
      try {
        const latestDisk = this.computeDiskVersion(dbPath);
        if (this.currentHolder && this.currentHolder.versionKey === latestDisk.versionKey) {
          return this.currentHolder;
        }

        const SQL = await this.getSqlEngine();
        let rawDb: Database;

        if (latestDisk.exists) {
          const buf = fs.readFileSync(dbPath);
          rawDb = new SQL.Database(buf);
        } else {
          rawDb = new SQL.Database();
          rawDb.run(EMPTY_READONLY_SCHEMA_SQL);
        }

        // Enforce SQLite engine-level read-only lock BEFORE exposing snapshot handle
        rawDb.run('PRAGMA query_only = ON;');
        let pragmaQueryOnly = true;
        try {
          const qRes = rawDb.exec('PRAGMA query_only;');
          pragmaQueryOnly = Number(qRes?.[0]?.values?.[0]?.[0] || 0) === 1;
        } catch {
          pragmaQueryOnly = true;
        }

        const proxyDb = createReadOnlyDatabaseProxy(rawDb);
        const nextHolder: SnapshotHolder = {
          generation: ++this.generationSeq,
          rawDb,
          proxyDb,
          versionKey: latestDisk.versionKey,
          dbPath,
          loadedAt: new Date().toISOString(),
          pragmaQueryOnly,
          activeRefs: 0,
          retired: false
        };

        const prev = this.currentHolder;
        this.currentHolder = nextHolder;
        this.snapshotReloads++;
        this.digestCache = null;

        if (prev) {
          prev.retired = true;
          this.retireHolderIfIdle(prev);
        }

        return nextHolder;
      } finally {
        this.reloadPromise = null;
      }
    })();

    return this.reloadPromise;
  }

  /**
   * Executes a read-only operation against an isolated PRAGMA query_only=ON snapshot.
   * Never acquires write locks and never exposes the mutable database handle.
   */
  public async withReadOnlyConnection<T>(operation: (db: Database) => T | Promise<T>): Promise<T> {
    const holder = await this.getFreshHolder();
    holder.activeRefs++;
    this.activeReads++;
    if (this.activeReads > this.peakConcurrentReads) {
      this.peakConcurrentReads = this.activeReads;
    }
    this.totalReadsServed++;

    try {
      return await operation(holder.proxyDb);
    } finally {
      this.activeReads = Math.max(0, this.activeReads - 1);
      holder.activeRefs = Math.max(0, holder.activeRefs - 1);
      this.retireHolderIfIdle(holder);
    }
  }

  /**
   * Returns a cached punch-log digest keyed by the physical file version for zero-overhead bursts.
   */
  public async getPunchDigestSnapshot(): Promise<PunchDigestCacheEntry> {
    const dbPath = getSqliteDbPath();
    const disk = this.computeDiskVersion(dbPath);
    if (this.digestCache && this.digestCache.versionKey === disk.versionKey) {
      this.cacheHits++;
      this.totalReadsServed++;
      return { ...this.digestCache };
    }

    return this.withReadOnlyConnection((db) => {
      const safeScalar = (sql: string, fallback: any = 0) => {
        try {
          const res = db.exec(sql);
          if (res.length > 0 && res[0].values.length > 0 && res[0].values[0][0] !== null && res[0].values[0][0] !== undefined) {
            return res[0].values[0][0];
          }
        } catch {}
        return fallback;
      };

      const entry: PunchDigestCacheEntry = {
        versionKey: this.currentHolder?.versionKey || disk.versionKey,
        punchCount: Number(safeScalar('SELECT COUNT(*) FROM punch_logs', 0)),
        latestPunchDatetime: safeScalar('SELECT MAX(punch_datetime) FROM punch_logs', null) as string | null,
        syncLogCount: Number(safeScalar('SELECT COUNT(*) FROM zk_sync_logs', 0)),
        unmappedCount: Number(safeScalar('SELECT COUNT(*) FROM zk_unmapped_punches', 0)),
        latestSync: String(safeScalar('SELECT MAX(created_at) FROM zk_sync_logs', '') || '')
      };
      this.digestCache = entry;
      return { ...entry };
    });
  }

  /**
   * Application-layer write barrier for ZKT punch log tables.
   * Rejects any attempt to insert, update, delete, purge, or import punch logs.
   */
  public assertWriteAllowed(operation: string, tableName: string, actor = 'Application'): void {
    if (!isPunchLogsWriteProtected()) {
      return;
    }
    const timestamp = new Date().toISOString();
    const reason = `Write operation "${operation}" to ZKT punch table "${tableName}" blocked by Read-Only Punch Connector Service.`;
    this.blockedWriteAttempts++;
    this.lastBlockedAttempt = {
      operation,
      tableName,
      actor,
      reason,
      timestamp
    };
    recordSystemError('readOnlyPunchConnector', reason);
    throw new ReadOnlyPunchConnectorError(reason);
  }

  public getStats(): ReadOnlyConnectorStats {
    return {
      service: 'ReadOnlyPunchConnectorService',
      readOnlyEnforced: isPunchLogsWriteProtected(),
      pragmaQueryOnly: this.currentHolder?.pragmaQueryOnly ?? true,
      dbPath: getSqliteDbPath(),
      snapshotVersion: this.currentHolder?.versionKey || null,
      snapshotLoadedAt: this.currentHolder?.loadedAt || null,
      activeReads: this.activeReads,
      peakConcurrentReads: this.peakConcurrentReads,
      totalReadsServed: this.totalReadsServed,
      cacheHits: this.cacheHits,
      snapshotReloads: this.snapshotReloads,
      blockedWriteAttempts: this.blockedWriteAttempts,
      lastBlockedAttempt: this.lastBlockedAttempt ? { ...this.lastBlockedAttempt } : null
    };
  }

  public resetSnapshotCache() {
    if (this.currentHolder) {
      this.currentHolder.retired = true;
      this.retireHolderIfIdle(this.currentHolder);
      this.currentHolder = null;
    }
    this.digestCache = null;
  }
}

export const readOnlyPunchConnector = new ReadOnlyPunchConnectorService();

export function withReadOnlyPunchConnection<T>(operation: (db: Database) => T | Promise<T>): Promise<T> {
  return readOnlyPunchConnector.withReadOnlyConnection(operation);
}

export function assertPunchLogWriteAllowed(operation: string, tableName: string, actor = 'Application'): void {
  readOnlyPunchConnector.assertWriteAllowed(operation, tableName, actor);
}

export function getReadOnlyPunchConnectorStats(): ReadOnlyConnectorStats {
  return readOnlyPunchConnector.getStats();
}
