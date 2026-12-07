import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../../src/server/db/db.ts'

const MIGRATIONS = join(import.meta.dirname, '..', '..', '..', 'src', 'server', 'db', 'migrations')

describe('openDb', () => {
  it('aynı dosyada iki kez açılınca göç yeniden uygulanmaz', () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-'))
    try {
      const path = join(dir, 'radar.db')
      const a = openDb(path)
      expect(a.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' })
      a.close()
      const b = openDb(path)
      const rows = b.prepare('SELECT version FROM schema_version').all()
      expect(rows).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }])
      b.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('003: sürüm 2 veritabanındaki eski profil satırları source = 1m alır', () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-'))
    try {
      const path = join(dir, 'radar.db')
      const old = new DatabaseSync(path)
      old.exec('CREATE TABLE schema_version (version INTEGER PRIMARY KEY)')
      for (const [v, f] of [[1, '001_init.sql'], [2, '002_signals.sql']] as const) {
        old.exec(readFileSync(join(MIGRATIONS, f), 'utf8'))
        old.prepare('INSERT INTO schema_version (version) VALUES (?)').run(v)
      }
      old.prepare(`INSERT INTO profiles (symbol, session, session_start, row_size, poc, vah, val, touched_at)
        VALUES ('BTC-USDT-SWAP', 'D', 0, 1, 5, 6, 4, NULL)`).run()
      old.close()
      const db = openDb(path)
      expect(db.prepare('SELECT source FROM profiles').all()).toEqual([{ source: '1m' }])
      expect(db.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({ v: 6 })
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('meşgul bekleme süresi 5 sn', () => {
    const db = openDb(':memory:')
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })
    db.close()
  })

  it(':memory: şemayı kurar', () => {
    const db = openDb(':memory:')
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name)
    for (const t of ['candles_1m', 'oi', 'funding', 'liquidations', 'profiles', 'levels_manual', 'gaps', 'settings']) {
      expect(names).toContain(t)
    }
  })
})
