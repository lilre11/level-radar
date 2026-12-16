import { DatabaseSync } from 'node:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const MIGRATIONS_DIR = join(import.meta.dirname, 'migrations')

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { timeout: 5000 }) // don't return SQLITE_BUSY right away while another connection writes
  if (path !== ':memory:') db.exec('PRAGMA journal_mode=WAL')
  migrate(db)
  return db
}

function migrate(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)')
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null }
  const current = row.v ?? 0
  const files = readdirSync(MIGRATIONS_DIR).filter(f => /^\d+_.*\.sql$/.test(f)).sort()
  for (const file of files) {
    const version = Number(file.split('_')[0])
    if (version <= current) continue
    db.exec('BEGIN')
    try {
      db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'))
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(version)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
}
