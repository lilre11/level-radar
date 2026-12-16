import { describe, expect, it } from 'vitest'
import {
  agoLabel, formatBytes, formatDuration, formatGapRange, formatInt, gapReasonLabel, profiles1sLabel, streamLabel, telegramStatusLabel,
} from '../../src/web/systemFormat.ts'

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN

describe('formatDuration', () => {
  it('seconds', () => { expect(formatDuration(18 * SEC)).toBe('18 s') })
  it('minutes', () => { expect(formatDuration(42 * MIN)).toBe('42 min') })
  it('minutes + seconds', () => { expect(formatDuration(MIN + 25 * SEC)).toBe('1 min 25 s') })
  it('hours + minutes', () => { expect(formatDuration(HOUR + 5 * MIN)).toBe('1 h 5 min') })
  it('whole hours', () => { expect(formatDuration(2 * HOUR)).toBe('2 h') })
  it('rounds to seconds, clamps negatives to zero', () => {
    expect(formatDuration(18_400)).toBe('18 s')
    expect(formatDuration(-5)).toBe('0 s')
  })
})

describe('formatBytes', () => {
  it('MB, decimal point', () => { expect(formatBytes(145_215_488)).toBe('145.2 MB') })
  it('KB', () => { expect(formatBytes(12_300)).toBe('12.3 KB') })
  it('GB', () => { expect(formatBytes(1_234_000_000)).toBe('1.2 GB') })
  it('bytes', () => { expect(formatBytes(512)).toBe('512 B') })
  it('zero', () => { expect(formatBytes(0)).toBe('0 B') })
})

describe('formatInt', () => {
  it('thousands comma', () => {
    expect(formatInt(576_943)).toBe('576,943')
    expect(formatInt(12)).toBe('12')
  })
})

describe('labels', () => {
  it('stream names', () => {
    expect(streamLabel('okx:public')).toBe('OKX · public')
    expect(streamLabel('okx:business')).toBe('OKX · candles')
    expect(streamLabel('okx:liquidations')).toBe('OKX · liquidations')
    expect(streamLabel('okx:funding-predicted')).toBe('OKX · predicted funding')
    expect(streamLabel('okx:oi-1m')).toBe('OKX · OI (1 min)')
    expect(streamLabel('okx:trades-taker')).toBe('OKX · taker volume')
  })
  it('unknown stream stays raw', () => { expect(streamLabel('foo:bar')).toBe('foo:bar') })
  it('reason', () => {
    expect(gapReasonLabel('offline')).toBe('Computer was off / asleep')
    expect(gapReasonLabel('outage')).toBe('OKX connection lost')
    expect(gapReasonLabel('weird')).toBe('weird')
  })
})

describe('agoLabel', () => {
  it('seconds', () => { expect(agoLabel(10_000, 7_000)).toBe('3 s ago') })
  it('minutes', () => { expect(agoLabel(11 * MIN, 0)).toBe('11 min ago') })
  it('hours', () => { expect(agoLabel(2 * HOUR + 5 * MIN, 0)).toBe('2 h ago') })
  it('null → dash', () => { expect(agoLabel(1000, null)).toBe('—') })
  it('clock skew never goes negative', () => { expect(agoLabel(1000, 3000)).toBe('0 s ago') })
})

describe('formatGapRange', () => {
  // 2026-11-30 09:20 UTC = 12:20 TRT
  const t0 = Date.UTC(2026, 10, 30, 9, 20)
  it('same day: end is time only', () => {
    expect(formatGapRange(t0, t0 + 42 * MIN)).toBe('30.11 12:20 – 13:02')
  })
  it('different day: end in full', () => {
    expect(formatGapRange(t0, t0 + 20 * HOUR)).toBe('30.11 12:20 – 01.12 08:20')
  })
  it('days split at midnight TRT', () => {
    // 20:50 UTC = 23:50 TRT; +20 min = 00:10 next day TRT
    const a = Date.UTC(2026, 10, 30, 20, 50)
    expect(formatGapRange(a, a + 20 * MIN)).toBe('30.11 23:50 – 01.12 00:10')
  })
})

describe('telegramStatusLabel', () => {
  it('four statuses with System page labels', () => {
    expect(telegramStatusLabel('disabled')).toEqual({ text: 'Off — no token', cls: 'warn' })
    expect(telegramStatusLabel('unbound')).toEqual({ text: 'No chat linked', cls: 'warn' })
    expect(telegramStatusLabel('running')).toEqual({ text: 'Running', cls: 'ok' })
    expect(telegramStatusLabel('error')).toEqual({ text: 'Error', cls: 'bad' })
  })
  it('unknown status as is', () => { expect(telegramStatusLabel('x')).toEqual({ text: 'x', cls: 'warn' }) })
})

describe('profiles1sLabel', () => {
  const st = { done: 3, pending: 5, running: false, lastError: null }
  it('error first', () => {
    expect(profiles1sLabel({ ...st, running: true, lastError: 'OKX 50000: x' })).toEqual({ text: 'error: OKX 50000: x', cls: 'warn-text' })
  })
  it('running', () => { expect(profiles1sLabel({ ...st, running: true })).toEqual({ text: '3/8 days · running', cls: '' }) })
  it('done', () => { expect(profiles1sLabel({ ...st, pending: 0 })).toEqual({ text: 'done', cls: 'ok-text' }) })
  it('pending', () => {
    expect(profiles1sLabel(st)).toEqual({ text: '5 days pending', cls: '' })
    expect(profiles1sLabel({ ...st, pending: 1 })).toEqual({ text: '1 day pending', cls: '' })
  })
})
