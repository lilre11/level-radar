import { describe, expect, it } from 'vitest'
import { OkxError, OkxRest } from '../../../../src/server/feeds/okx/rest.ts'
import { fetchInstrument } from '../../../../src/server/feeds/okx/rest.ts'
import { parseCandleRow } from '../../../../src/server/feeds/okx/normalize.ts'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('OkxRest', () => {
  it("51000 -> OkxError, yeniden deneme yok (1 istek)", async () => {
    let calls = 0
    const rest = new OkxRest({
      fetchFn: (async () => { calls++; return json({ code: '51000', msg: 'Parameter bar error', data: [] }) }) as typeof fetch,
      sleep: async () => {},
    })
    await expect(rest.get('/api/v5/market/candles', { instId: 'X' })).rejects.toMatchObject({ name: 'OkxError', code: '51000' })
    expect(calls).toBe(1)
  })

  it('50011, 429 ve ağ hatasında 1,2,4,8,16 sn bekleyip dener; sonra OkxError', async () => {
    const sleeps: number[] = []
    let calls = 0
    const rest = new OkxRest({
      fetchFn: (async () => {
        calls++
        if (calls === 1) return json({ code: '50011', msg: 'rate', data: [] })
        if (calls === 2) return json({}, 429)
        if (calls === 3) throw new TypeError('fetch failed')
        return json({ code: '50011', msg: 'rate', data: [] })
      }) as typeof fetch,
      sleep: async ms => { sleeps.push(ms) },
    })
    const err = await rest.get('/api/v5/market/candles', {}).catch(e => e)
    expect(err).toBeInstanceOf(OkxError)
    expect(err.code).toBe('50011')
    expect(calls).toBe(6)
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 16000])
  })

  it('başarıdan sonra data döner', async () => {
    let calls = 0
    const rest = new OkxRest({
      fetchFn: (async () => (++calls === 1 ? json({}, 429) : json({ code: '0', msg: '', data: [['1']] }))) as typeof fetch,
      sleep: async () => {},
    })
    expect(await rest.get('/api/v5/market/candles', {})).toEqual([['1']])
  })

  it('fetchInstrument ctVal/tickSz/lotSz sayıya çevirir', async () => {
    const urls: string[] = []
    const rest = new OkxRest({
      fetchFn: (async (u: string) => {
        urls.push(u)
        return json({ code: '0', msg: '', data: [{ instId: 'BTC-USDT-SWAP', ctVal: '0.01', tickSz: '0.1', lotSz: '0.01' }] })
      }) as unknown as typeof fetch,
      sleep: async () => {},
    })
    expect(await fetchInstrument(rest, 'BTC-USDT-SWAP')).toEqual({ instId: 'BTC-USDT-SWAP', ctVal: 0.01, tickSz: 0.1, lotSz: 0.01 })
    expect(urls[0]).toContain('instType=SWAP')
    expect(urls[0]).toContain('instId=BTC-USDT-SWAP')
  })
})

describe('parseCandleRow', () => {
  it('OKX satırını Candle yapar', () => {
    const { candle, confirm } = parseCandleRow(['1700000000000', '1', '3', '0.5', '2', '100', '1.5', '150', '1'])
    expect(candle).toEqual({
      ts: 1700000000000, o: 1, h: 3, l: 0.5, c: 2, volCoin: 1.5, volQuote: 150, takerBuyCoin: null, takerCoverage: null,
    })
    expect(confirm).toBe(true)
    expect(parseCandleRow(['1', '1', '1', '1', '1', '0', '0', '0', '0']).confirm).toBe(false)
  })
})
