import type { DatabaseSync } from 'node:sqlite'

export function kvGet<T>(db: DatabaseSync, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined
  return row === undefined ? undefined : (JSON.parse(row.value) as T)
}

export function kvSet(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value))
}
