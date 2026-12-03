import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../../src/server/db/db.ts'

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
      expect(rows).toEqual([{ version: 1 }, { version: 2 }])
      b.close()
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
