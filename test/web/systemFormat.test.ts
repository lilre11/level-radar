import { describe, expect, it } from 'vitest'
import {
  agoLabel, formatBytes, formatDuration, formatGapRange, formatInt, gapReasonLabel, profiles1sLabel, streamLabel, telegramStatusLabel,
} from '../../src/web/systemFormat.ts'

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN

describe('formatDuration', () => {
  it('saniye', () => { expect(formatDuration(18 * SEC)).toBe('18 sn') })
  it('dakika', () => { expect(formatDuration(42 * MIN)).toBe('42 dk') })
  it('dakika + saniye', () => { expect(formatDuration(MIN + 25 * SEC)).toBe('1 dk 25 sn') })
  it('saat + dakika', () => { expect(formatDuration(HOUR + 5 * MIN)).toBe('1 sa 5 dk') })
  it('tam saat', () => { expect(formatDuration(2 * HOUR)).toBe('2 sa') })
  it('saniyeye yuvarlar, negatifi sıfırlar', () => {
    expect(formatDuration(18_400)).toBe('18 sn')
    expect(formatDuration(-5)).toBe('0 sn')
  })
})

describe('formatBytes', () => {
  it('MB, Türkçe ondalık', () => { expect(formatBytes(145_215_488)).toBe('145,2 MB') })
  it('KB', () => { expect(formatBytes(12_300)).toBe('12,3 KB') })
  it('GB', () => { expect(formatBytes(1_234_000_000)).toBe('1,2 GB') })
  it('bayt', () => { expect(formatBytes(512)).toBe('512 B') })
  it('sıfır', () => { expect(formatBytes(0)).toBe('0 B') })
})

describe('formatInt', () => {
  it('binlik nokta', () => {
    expect(formatInt(576_943)).toBe('576.943')
    expect(formatInt(12)).toBe('12')
  })
})

describe('etiketler', () => {
  it('akış adları', () => {
    expect(streamLabel('okx:public')).toBe('OKX · genel')
    expect(streamLabel('okx:business')).toBe('OKX · mum')
    expect(streamLabel('okx:liquidations')).toBe('OKX · likidasyon')
    expect(streamLabel('okx:funding-predicted')).toBe('OKX · tahmini funding')
    expect(streamLabel('okx:oi-1m')).toBe('OKX · OI (1 dk)')
    expect(streamLabel('okx:trades-taker')).toBe('OKX · alıcı hacmi')
  })
  it('bilinmeyen akış ham', () => { expect(streamLabel('foo:bar')).toBe('foo:bar') })
  it('sebep', () => {
    expect(gapReasonLabel('offline')).toBe('Bilgisayar kapalı / uykudaydı')
    expect(gapReasonLabel('outage')).toBe('OKX bağlantısı kesildi')
    expect(gapReasonLabel('weird')).toBe('weird')
  })
})

describe('agoLabel', () => {
  it('saniye', () => { expect(agoLabel(10_000, 7_000)).toBe('3 sn önce') })
  it('dakika', () => { expect(agoLabel(11 * MIN, 0)).toBe('11 dk önce') })
  it('saat', () => { expect(agoLabel(2 * HOUR + 5 * MIN, 0)).toBe('2 sa önce') })
  it('null → tire', () => { expect(agoLabel(1000, null)).toBe('—') })
  it('saat kayması negatif çıkmaz', () => { expect(agoLabel(1000, 3000)).toBe('0 sn önce') })
})

describe('formatGapRange', () => {
  // 2026-11-30 09:20 UTC = 12:20 TSİ
  const t0 = Date.UTC(2026, 10, 30, 9, 20)
  it('aynı gün: bitiş yalnız saat', () => {
    expect(formatGapRange(t0, t0 + 42 * MIN)).toBe('30.11 12:20 – 13:02')
  })
  it('farklı gün: bitiş tam', () => {
    expect(formatGapRange(t0, t0 + 20 * HOUR)).toBe('30.11 12:20 – 01.12 08:20')
  })
  it('gece yarısı TSİ ile ayrılan günler', () => {
    // 20:50 UTC = 23:50 TSİ; +20 dk = 00:10 ertesi gün TSİ
    const a = Date.UTC(2026, 10, 30, 20, 50)
    expect(formatGapRange(a, a + 20 * MIN)).toBe('30.11 23:50 – 01.12 00:10')
  })
})

describe('telegramStatusLabel', () => {
  it('dört durum Sistem sayfası etiketleriyle', () => {
    expect(telegramStatusLabel('disabled')).toEqual({ text: 'Kapalı — token yok', cls: 'warn' })
    expect(telegramStatusLabel('unbound')).toEqual({ text: 'Sohbet bağlı değil', cls: 'warn' })
    expect(telegramStatusLabel('running')).toEqual({ text: 'Çalışıyor', cls: 'ok' })
    expect(telegramStatusLabel('error')).toEqual({ text: 'Hata', cls: 'bad' })
  })
  it('bilinmeyen durum olduğu gibi', () => { expect(telegramStatusLabel('x')).toEqual({ text: 'x', cls: 'warn' }) })
})

describe('profiles1sLabel', () => {
  const st = { done: 3, pending: 5, running: false, lastError: null }
  it('hata önce', () => {
    expect(profiles1sLabel({ ...st, running: true, lastError: 'OKX 50000: x' })).toEqual({ text: 'hata: OKX 50000: x', cls: 'warn-text' })
  })
  it('sürüyor', () => { expect(profiles1sLabel({ ...st, running: true })).toEqual({ text: '3/8 gün · sürüyor', cls: '' }) })
  it('tamam', () => { expect(profiles1sLabel({ ...st, pending: 0 })).toEqual({ text: 'tamam', cls: 'ok-text' }) })
  it('bekliyor', () => { expect(profiles1sLabel(st)).toEqual({ text: '5 gün bekliyor', cls: '' }) })
})
