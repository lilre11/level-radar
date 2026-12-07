import type { DatabaseSync } from 'node:sqlite'
import type { SignalTf, Trigger } from '../../shared/signals.ts'
import { kvGet, kvSet } from '../db/kv.ts'
import { upsertParamVersion } from '../db/signals.ts'
import type { LevelSettings } from '../levels/engine.ts'

export interface SignalSettings {
  /** Etkin tetikler; varsayılanda hepsi kapalı (yeni sinyal üretilmez, seviye dokunma alarmı çalışır); seçilebilir kalır. */
  triggers: Trigger[]
  timeframes: SignalTf[]
  crtTimeframes: SignalTf[]
  bufferAtr: number
  minSlAtr: number
  maxSlPct: number
  minR: number
  minScore: number
  dedupHours: number
  timeoutBars: number
  breakoutAcceptBars: number
  breakoutRetestTo: number
  breakoutBufferPct: number
}

export const DEFAULT_SIGNAL_SETTINGS: SignalSettings = {
  triggers: [],
  timeframes: ['15m', '1h', '4h'],
  crtTimeframes: ['1h', '4h'],
  bufferAtr: 0.25,
  minSlAtr: 0.3,
  maxSlPct: 0.03,
  minR: 1.5,
  minScore: 50,
  dedupHours: 4,
  timeoutBars: 48,
  breakoutAcceptBars: 2,
  breakoutRetestTo: 14,
  breakoutBufferPct: 0.001,
}

export interface PositionSettings { balance: number | null; riskPct: number; feePct: number }

export const DEFAULT_POSITION_SETTINGS: PositionSettings = { balance: null, riskPct: 1, feePct: 0.05 }

/** P2-K5: kv `signalSettings` (yazan arayüz Aşama 3'te) varsayılanların üzerine. */
export function loadSignalSettings(db: DatabaseSync): SignalSettings {
  return { ...DEFAULT_SIGNAL_SETTINGS, ...kvGet<Partial<SignalSettings>>(db, 'signalSettings') }
}

export function loadPositionSettings(db: DatabaseSync): PositionSettings {
  return { ...DEFAULT_POSITION_SETTINGS, ...kvGet<Partial<PositionSettings>>(db, 'positionSettings') }
}

const inRange = (v: number, lo: number, hi: number): boolean => Number.isFinite(v) && v >= lo && v <= hi

/** Bakiye null ya da > 0; risk %0,05–10; ücret %0–0,5 (taraf başına). Geçersizse hata fırlatır, saklamaz. */
export function savePositionSettings(db: DatabaseSync, p: PositionSettings): void {
  if (p.balance !== null && !(Number.isFinite(p.balance) && p.balance > 0)) throw new Error('Bakiye boş ya da sıfırdan büyük olmalı')
  if (!inRange(p.riskPct, 0.05, 10)) throw new Error('Risk %0,05 ile %10 arasında olmalı')
  if (!inRange(p.feePct, 0, 0.5)) throw new Error('Ücret %0 ile %0,5 arasında olmalı')
  kvSet(db, 'positionSettings', { balance: p.balance, riskPct: p.riskPct, feePct: p.feePct })
}

/** Anahtarları sıralı JSON: kv'den gelen nesnelerin anahtar sırası sürüm üretmesin. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}

/**
 * Spec §10.5: sürümü etkileyen ayarlar = sinyal ayarları + seviye kaynakları, nPOC sınırları, confluence toleransı.
 * Profil satır boyu ayar değil (rowSizeFor sabiti); manuel seviyeler ve bakiye/risk sürüme girmez; ücret (`feePct`),
 * net-R filtresini etkilediği için girer. `gate` sabiti minR'nin hangi R'ye uygulandığını işaretler ('net' = TP1'e
 * gidiş-dönüş ücreti düşülmüş R; öncesi brüt R'ydi).
 * `profile` sabiti profil yöntemini işaretler: 'D-1s' = kapanmış günlük profiller 1 sn mumlardan (Task 18); yöntem
 * değişince bir kez yeni sürüm oluşur, istatistikler öncesini/sonrasını ayırır. `deep` sabiti derin seviyelerin yöntemini
 * ('1h-v1' = 2020'den 1H mumlar) işaretler; `levels.deep` mesafe sınırıdır.
 */
export function currentParamVersion(db: DatabaseSync, levels: LevelSettings, signal: SignalSettings, now: number): number {
  const json = stableJson({
    signal,
    profile: 'D-1s',
    deep: '1h-v1',
    gate: 'net',
    feePct: loadPositionSettings(db).feePct,
    levels: {
      sources: levels.sources, npoc: levels.npoc, deep: levels.deep, confluencePct: levels.confluencePct, atrMult: levels.atrMult,
    },
  })
  return upsertParamVersion(db, json, now)
}
