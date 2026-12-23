import Database from 'better-sqlite3';

/**
 * テスト用の軽量 Cloudflare D1 互換シム（better-sqlite3 ベース）。
 * PRAGMA foreign_keys = ON、FTS5、db.batch() の原子的トランザクションを再現する。
 */
export function createSqliteD1(migrationSql: string): D1Database {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(migrationSql);

  class ShimStatement {
    private bound: unknown[] = [];
    constructor(private readonly sql: string) {}

    bind(...values: unknown[]) {
      const next = new ShimStatement(this.sql);
      next.bound = values.map((v) => (v === undefined ? null : v));
      return next;
    }

    async first<T = unknown>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(this.sql);
      const row = stmt.get(...this.bound) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) return (row[colName] as T) ?? null;
      return row as T;
    }

    async all<T = unknown>(): Promise<D1Result<T>> {
      const stmt = sqlite.prepare(this.sql);
      const results = stmt.all(...this.bound) as T[];
      return {
        results,
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: results.length,
          rows_written: 0,
          last_row_id: 0,
          changed_db: false,
          changes: 0,
        },
      };
    }

    async run(): Promise<D1Result<unknown>> {
      const stmt = sqlite.prepare(this.sql);
      const info = stmt.run(...this.bound);
      return {
        results: [],
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: 0,
          rows_written: info.changes,
          last_row_id: Number(info.lastInsertRowid ?? 0),
          changed_db: info.changes > 0,
          changes: info.changes,
        },
      };
    }

    execSyncInternal(): D1Result<unknown> {
      const stmt = sqlite.prepare(this.sql);
      if (stmt.reader) {
        const results = stmt.all(...this.bound);
        return {
          results,
          success: true,
          meta: {
            duration: 0,
            size_after: 0,
            rows_read: results.length,
            rows_written: 0,
            last_row_id: 0,
            changed_db: false,
            changes: 0,
          },
        };
      }
      const info = stmt.run(...this.bound);
      return {
        results: [],
        success: true,
        meta: {
          duration: 0,
          size_after: 0,
          rows_read: 0,
          rows_written: info.changes,
          last_row_id: Number(info.lastInsertRowid ?? 0),
          changed_db: info.changes > 0,
          changes: info.changes,
        },
      };
    }
  }

  const db = {
    prepare(query: string) {
      return new ShimStatement(query);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const tx = sqlite.transaction((stmts: ShimStatement[]) =>
        stmts.map((s) => s.execSyncInternal())
      );
      return tx(statements as unknown as ShimStatement[]) as D1Result<T>[];
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
  };

  return db as unknown as D1Database;
}
