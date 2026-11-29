import { Database } from 'sql.js';
import {
  getSqliteDb,
  saveSqliteDb,
  getSqliteDbPath,
  _createDatabaseBackupUnlocked,
  withSqliteWriteLock,
  getSqliteHealthMeta
} from './sqliteDb.js';
import {
  assertPunchLogWriteAllowed,
  isPunchLogsWriteProtected,
  readOnlyPunchConnector,
  withReadOnlyPunchConnection
} from './readOnlyPunchConnector.js';

export function getPunchLogsHealthMeta() {
  return getSqliteHealthMeta();
}

export function getPunchLogsDbPath(): string {
  return getSqliteDbPath();
}

export function closeAndResetPunchLogsDbHandle() {
  readOnlyPunchConnector.resetSnapshotCache();
}

export async function getPunchLogsDb(): Promise<Database> {
  if (isPunchLogsWriteProtected()) {
    assertPunchLogWriteAllowed('OPEN_WRITABLE_PUNCH_DB', 'punch_logs');
  }
  return getSqliteDb();
}

export async function withReadOnlyPunchLogsSnapshot<T>(operation: (db: Database) => T | Promise<T>): Promise<T> {
  return withReadOnlyPunchConnection(operation);
}

export function savePunchLogsDb() {
  if (isPunchLogsWriteProtected()) {
    assertPunchLogWriteAllowed('SAVE_PUNCH_DB', 'punch_logs');
  }
  saveSqliteDb();
}

export function _createPunchLogsBackupUnlocked(label?: string): string {
  return _createDatabaseBackupUnlocked(label);
}

export async function getTotalPunchLogsCount(): Promise<number> {
  const digest = await readOnlyPunchConnector.getPunchDigestSnapshot();
  return digest.punchCount;
}

export function withPunchLogsWriteLock<T>(operation: () => Promise<T>): Promise<T> {
  return withSqliteWriteLock(operation);
}
