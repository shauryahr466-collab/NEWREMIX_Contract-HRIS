import { Database } from 'sql.js';
import {
  getSqliteDb,
  saveSqliteDb,
  getSqliteDbPath,
  _createDatabaseBackupUnlocked,
  withSqliteWriteLock,
  withReadOnlySqliteSnapshot,
  getSqliteHealthMeta
} from './sqliteDb.js';

export function getPunchLogsHealthMeta() {
  return getSqliteHealthMeta();
}

export function getPunchLogsDbPath(): string {
  return getSqliteDbPath();
}

export function closeAndResetPunchLogsDbHandle() {
  // Unified into Database.db; managed directly by sqliteDb.ts
}

export async function getPunchLogsDb(): Promise<Database> {
  return getSqliteDb();
}

export async function withReadOnlyPunchLogsSnapshot<T>(operation: (db: Database) => T): Promise<T> {
  return withReadOnlySqliteSnapshot(operation);
}

export function savePunchLogsDb() {
  saveSqliteDb();
}

export function _createPunchLogsBackupUnlocked(label?: string): string {
  return _createDatabaseBackupUnlocked(label);
}

export async function getTotalPunchLogsCount(): Promise<number> {
  return withReadOnlySqliteSnapshot((db) => {
    try {
      const res = db.exec('SELECT COUNT(*) FROM punch_logs');
      return res.length > 0 && res[0].values.length > 0 ? Number(res[0].values[0][0] || 0) : 0;
    } catch {
      return 0;
    }
  });
}

export function withPunchLogsWriteLock<T>(operation: () => Promise<T>): Promise<T> {
  return withSqliteWriteLock(operation);
}
