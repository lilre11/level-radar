import { describe, it, expect } from 'vitest'
import { alertMessage, alertOutcomeMessage, escapeHtml, signalMessage, updateMessage, startReply } from '../../../src/server/notify/format.ts'
import type { Level, InstrumentInfo } from '../../../src/shared/types.ts'
import type { Signal, SignalUpdate } from '../../../src/shared/signals.ts'
import type { LevelAlert } from '../../../src/shared/alerts.ts'

const SYM = 'BTC-USDT-SWAP'
const inst: InstrumentInfo = { instId: SYM, ctVal: 0.01, tickSz: 0.1, lotSz: 1 }
const lvl = (id: string, kind: Level['kind'], family: Level['family'], price: number, label: string): Level =>
  ({ id, symbol: SYM, kind, family, price, label })

function mk(over: Partial<Signal> = {}): Signal {
  return {
    id: 128, ts: Date.UTC(2026, 11, 4, 11, 0), symbol: SYM, tf: '1h', trigger: 'reaction', direction: 'long',
    entry: 94310, sl: 93880, tp1: 95100, tp2: 96400, score: 72,
    scoreParts: [
      { key: 'trigger', points: 25 }, { key: 'families', points: 8 }, { key: 'liq', points: 10 },
      { key: 'oi', points: 10 }, { key: 'funding', points: 0 }, { key: 'volume', points: null }, { key: 'macro', points: null },
    ],
    zoneMembers: ['PDL:1', 'NPOC_W:1'], families: ['daily', 'npoc'],
    levelsSnapshot: [lvl('PDL:1', 'PDL', 'daily', 94200, 'PDL'), lvl('NPOC_W:1', 'NPOC_W', 'npoc', 94250, 'weekly nPOC')],
    notes: [], paramVersion: 1, sent: true, reasons: [], primaryState: null,
    state: 'open', tp1Hit: false, rGross: null, rNet: null, mfeR: 0, maeR: 0, resolvedAt: null,
    lastCheckedTs: 0, userAction: null, telegramMsgId: null,
    ...over,
  }
}
const pos = { balance: 5000, riskPct: 2, feePct: 0.05 } // risk 100 $

describe('escapeHtml', () => {
  it('escapes & < >; & first', () => {
    expect(escapeHtml('a<b>&c')).toBe('a&lt;b&gt;&amp;c')
    expect(escapeHtml('&lt;')).toBe('&amp;lt;')
  })
})

describe('signalMessage (spec 12.3)', () => {
  it('example signal lines, with English numbers', () => {
    const { text, buttons } = signalMessage(mk(), { inst, pos })
    expect(text.split('\n')).toEqual([
      '🟢 LONG · BTC · 1h · Confidence 72',
      'Trigger: Level reaction — PDL 94,200.0 (+ weekly nPOC · 2 families)',
      'Entry 94,310.0 · SL 93,880.0 (−0.46%)',
      'TP1 95,100.0 (1.8R) · TP2 96,400.0 (4.9R)',
      'Support: Liquidation +10 · OI +10',
      'Size: 23 contracts = 0.23 BTC ≈ 21,691 $ · risk 100 $ · ≥ 4.4x',
    ])
    expect(buttons).toEqual([{ text: '✅ Took it', data: 't:128' }, { text: '❌ Skipped', data: 'k:128' }])
  })

  it('short: red, SL above, ETH short name; only TP1 when there is no TP2', () => {
    const s = mk({
      symbol: 'ETH-USDT-SWAP', direction: 'short', entry: 3000, sl: 3030, tp1: 2940, tp2: null,
      zoneMembers: ['PDH:1'], families: ['daily'], levelsSnapshot: [lvl('PDH:1', 'PDH', 'daily', 3010, 'PDH')],
      scoreParts: [{ key: 'trigger', points: 25 }],
    })
    const { text } = signalMessage(s, { inst: { instId: 'ETH-USDT-SWAP', ctVal: 0.1, tickSz: 0.01, lotSz: 1 }, pos: { balance: null, riskPct: 1, feePct: 0.05 } })
    expect(text.split('\n')).toEqual([
      '🔴 SHORT · ETH · 1h · Confidence 72',
      'Trigger: Level reaction — PDH 3,010.00',
      'Entry 3,000.00 · SL 3,030.00 (+1.00%)',
      'TP1 2,940.00 (2.0R)',
    ])
  })

  it('no position line without a balance; no Support line without a score component that has points', () => {
    const { text } = signalMessage(mk({ scoreParts: [{ key: 'trigger', points: 25 }, { key: 'oi', points: null }] }),
      { inst, pos: { balance: null, riskPct: 1, feePct: 0.05 } })
    expect(text).not.toContain('Size:')
    expect(text).not.toContain('Support:')
  })

  it('no line when the position size cannot be computed (risk is not enough for one lot)', () => {
    const { text } = signalMessage(mk(), { inst, pos: { balance: 100, riskPct: 1, feePct: 0.05 } })
    expect(text).not.toContain('Size:')
  })

  it('test: a TEST line at the top, no buttons', () => {
    const { text, buttons } = signalMessage(mk(), { inst, pos, test: true })
    expect(text.split('\n')[0]).toBe('🧪 TEST')
    expect(text.split('\n')[1]).toBe('🟢 LONG · BTC · 1h · Confidence 72')
    expect(buttons).toEqual([])
  })

  it('labels are HTML-escaped', () => {
    const s = mk({ zoneMembers: ['M:1'], families: ['manual'], levelsSnapshot: [lvl('M:1', 'MANUAL', 'manual', 94200, '<b>R&D</b>')] })
    const { text } = signalMessage(s, { inst, pos })
    expect(text).toContain('Trigger: Level reaction — &lt;b&gt;R&amp;D&lt;/b&gt; 94,200.0')
    expect(text).not.toContain('<b>')
  })

  it('the text does not exceed 4096 characters and leaves no partial entity (&amp)', () => {
    const s = mk({ zoneMembers: ['M:1'], families: ['manual'], levelsSnapshot: [lvl('M:1', 'MANUAL', 'manual', 94200, '&'.repeat(5000))] })
    const { text } = signalMessage(s, { inst, pos })
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text).toMatch(/(&amp;)+…$/)
  })
})

describe('updateMessage', () => {
  const u = (state: SignalUpdate['state'], rGross: number | null): SignalUpdate =>
    ({ signalId: 128, ts: 0, state, price: 95100, rGross, rNet: null })

  it('TP1 (two targets): the tracker gives no rGross on the intermediate update, R is computed from the plan and the tail is written', () => {
    expect(updateMessage(mk(), u('tp1', null))).toBe('🎯 TP1 hit · BTC LONG #128 · +1.8R — consider moving the stop to entry')
  })
  it('TP1 (single target, final): rGross is used and the "move the stop" tail is not written', () => {
    expect(updateMessage(mk({ tp2: null }), u('tp1', 1.8))).toBe('🎯 TP1 hit · BTC LONG #128 · +1.8R')
  })
  it('TP2, SL, BE, timeout, ambiguous', () => {
    expect(updateMessage(mk(), u('tp2', 4.86))).toBe('🏁 TP2 hit · BTC LONG #128 · +4.9R')
    expect(updateMessage(mk({ direction: 'short' }), u('sl', -1))).toBe('🛑 Stopped out · BTC SHORT #128 · −1.0R')
    expect(updateMessage(mk(), u('be', 0))).toBe('⚖️ Breakeven (BE) · BTC LONG #128 · stop closed at entry after TP1')
    expect(updateMessage(mk(), u('timeout', -0.3))).toBe('⏱ Timeout · BTC LONG #128 · −0.3R')
    expect(updateMessage(mk(), u('ambiguous', -1))).toBe('❓ Ambiguous · BTC LONG #128 — both SL and TP1 were seen in the same minute, order unknown (not counted as a win)')
  })
  it('no R part is written when there is no R', () => {
    expect(updateMessage(mk(), u('timeout', null))).toBe('⏱ Timeout · BTC LONG #128')
  })
})

describe('startReply (P2-K1)', () => {
  it('gives the chat ID and the .env instruction', () => {
    const t = startReply(123456789, false)
    expect(t).toContain('<code>123456789</code>')
    expect(t).toContain('TELEGRAM_CHAT_ID')
    expect(t).toContain('.env')
    expect(t).toContain('restart the app')
  })
  it('also says so when already configured', () => {
    const t = startReply(-100200, true)
    expect(t).toContain('<code>-100200</code>')
    expect(t).toContain('already connected')
  })
})

describe('alertMessage (level touch alert)', () => {
  const alert = (over: Partial<LevelAlert> = {}): LevelAlert => ({
    id: 1, ts: 0, symbol: SYM, side: 'from_below', price: 97310, zoneLow: 97250, zoneHigh: 97310,
    members: [lvl('W:1', 'WO', 'weekly', 97250, 'Weekly open'), lvl('N:1', 'NPOC_W', 'npoc', 97310, 'nPOC')],
    nextAbove: 98100, nextBelow: 96400, sent: false, touchNo: 1, retest: false, ...over,
  })

  it('zone, direction, members and neighbouring zones; no trade plan', () => {
    expect(alertMessage(alert(), { inst })).toBe(
      '🔔 BTC 97,250.0–97,310.0 zone touched from below (Weekly open, nPOC) — touch 1. Above: 98,100.0 · Below: 96,400.0',
    )
    expect(alertMessage(alert(), { inst })).not.toMatch(/Entry|SL|TP/)
  })

  it('from above; a single-level zone says "level"; a missing neighbour drops out of the line, and with neither there is no period or neighbour part', () => {
    const one = alert({ side: 'from_above', zoneLow: 97250, zoneHigh: 97250, members: [lvl('W:1', 'WO', 'weekly', 97250, 'Weekly open')], nextBelow: null })
    expect(alertMessage(one, { inst })).toBe(
      '🔔 BTC 97,250.0 level touched from above (Weekly open) — touch 1. Above: 98,100.0',
    )
    expect(alertMessage({ ...one, nextAbove: null }, { inst })).toBe(
      '🔔 BTC 97,250.0 level touched from above (Weekly open) — touch 1',
    )
  })

  it('2nd touch + retest: the touch info is in the header, no direction or confidence line', () => {
    const one = alert({ zoneLow: 97250, zoneHigh: 97250, members: [lvl('V:1', 'VWAP_D', 'vwap', 97250, 'VWAP')], nextAbove: null, nextBelow: null })
    const text = alertMessage({ ...one, touchNo: 2, retest: true }, { inst })
    expect(text).toBe('🔔 BTC 97,250.0 level touched from below (VWAP) — touch 2, retest')
    expect(text.split('\n')).toHaveLength(1)
    expect(text).not.toMatch(/Long|Short|Confidence|consider/)
  })

  it('when price is given, the distance to the zone is on the second line; without it there is no line', () => {
    const zone = alert() // 97,250–97,310
    expect(alertMessage(zone, { inst, price: 97150 }).split('\n')[1]).toBe('💲 Now: 97,150.0 · 100.0 below the zone (0.10%)')
    expect(alertMessage(zone, { inst, price: 97410 }).split('\n')[1]).toBe('💲 Now: 97,410.0 · 100.0 above the zone (0.10%)')
    expect(alertMessage(zone, { inst, price: 97300 }).split('\n')[1]).toBe('💲 Now: 97,300.0 · inside the zone')
    const one = alert({ zoneLow: 97250, zoneHigh: 97250 })
    expect(alertMessage(one, { inst, price: 97200 }).split('\n')[1]).toBe('💲 Now: 97,200.0 · 50.0 below the level (0.05%)')
    expect(alertMessage(one, { inst, price: 97250 }).split('\n')[1]).toBe('💲 Now: 97,250.0 · at the level')
    expect(alertMessage(zone, { inst, price: null }).split('\n')).toHaveLength(1)
  })

  it('labels are HTML-escaped; more than four members are shortened with "+N"; test header', () => {
    const many = alert({ members: Array.from({ length: 6 }, (_, i) => lvl(`m${i}`, 'PDL', 'daily', 97250 + i, i === 0 ? 'A<B' : `L${i}`)) })
    const text = alertMessage(many, { inst, test: true })
    expect(text.split('\n')[0]).toBe('🧪 TEST')
    expect(text).toContain('(A&lt;B, L1, L2, L3, +2)')
    expect(text.split('\n')).toHaveLength(2)
  })
})

describe('alertMessage: trade plan', () => {
  const alert = (over: Partial<LevelAlert> = {}): LevelAlert => ({
    id: 1, ts: 0, symbol: SYM, side: 'from_below', price: 97310, zoneLow: 97250, zoneHigh: 97310,
    members: [lvl('W:1', 'WO', 'weekly', 97250, 'Weekly open')], nextAbove: 98000, nextBelow: null, sent: false, touchNo: 1, retest: false, ...over,
  })
  const HEAD = '🔔 BTC 97,250.0–97,310.0 zone touched from below (Weekly open) — touch 1. Above: 98,000.0'

  it('open plan: after the header the direction, entry, TP/SL (% from entry) and fee R', () => {
    const plan = { dir: 'long', entry: 97123.4, tp: 98000, sl: 95370.2, feeR: 0.05, skip: null } as const
    expect(alertMessage(alert({ plan }), { inst })).toBe(
      `${HEAD}\n➡️ Long · Entry 97,123.4 · TP 98,000.0 (+0.90%) · SL 95,370.2 (−1.81%) · fee 0.05R`,
    )
  })

  it('short: TP below the entry, SL above; the "Now" line comes after the plan line', () => {
    const plan = { dir: 'short', entry: 100, tp: 90, sl: 120, feeR: 0.0123, skip: null } as const
    const lines = alertMessage(alert({ plan }), { inst, price: 97300 }).split('\n')
    expect(lines[1]).toBe('➡️ Short · Entry 100.0 · TP 90.0 (−10.00%) · SL 120.0 (+20.00%) · fee 0.01R')
    expect(lines[2]).toMatch(/^💲 Now/)
  })

  it('no trade: the reason is written in English', () => {
    const line = (skip: 'no_key_level' | 'tp_behind_entry' | 'fee_over_cap', feeR: number | null) =>
      alertMessage(alert({ plan: { dir: 'long', entry: 97300, skip, feeR } }), { inst }).split('\n')[1]
    expect(line('no_key_level', null)).toBe('➡️ No trade (no non-VWAP zone in the trade direction)')
    expect(line('tp_behind_entry', null)).toBe('➡️ No trade (target is on the wrong side of the entry)')
    expect(line('fee_over_cap', 0.123)).toBe('➡️ No trade (fee in R exceeds the cap: 0.12R)')
  })

  it('old row (no plan / null): the message is unchanged', () => {
    expect(alertMessage(alert(), { inst })).toBe(HEAD)
    expect(alertMessage(alert({ plan: null }), { inst })).toBe(HEAD)
  })
})

describe('alertOutcomeMessage', () => {
  const base: LevelAlert = { id: 1, ts: 0, symbol: SYM, side: 'from_below', price: 1, zoneLow: 1, zoneHigh: 1, members: [], nextAbove: null, nextBelow: null, sent: true, touchNo: 1, retest: false }
  it('TP and SL, net R with two decimals', () => {
    expect(alertOutcomeMessage({ ...base, outcome: { result: 'tp', ts: 1, rNet: 0.45 } })).toBe('🎯 TP hit · +0.45R net')
    expect(alertOutcomeMessage({ ...base, outcome: { result: 'sl', ts: 1, rNet: -1.05 } })).toBe('🛑 Stopped out · −1.05R net')
  })
  it('null when there is no outcome', () => {
    expect(alertOutcomeMessage({ ...base })).toBeNull()
    expect(alertOutcomeMessage({ ...base, outcome: null })).toBeNull()
  })
})
