import Database from 'better-sqlite3';
import { SCHEMA_SQL } from './schema.js';

export interface HubDb {
  db: Database.Database;
  close(): void;
}

/** 打开/初始化 Hub 数据库（WAL + 外键 + busy_timeout；迁移=全量 DDL，幂等 IF NOT EXISTS 不适用——新库建表、已有库由 migrate 层处理（Phase 1 后续）） */
export function openDatabase(path: string): HubDb {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA_SQL);
  return { db, close: () => db.close() };
}

export * from './types.js';
export * from './repositories.js';