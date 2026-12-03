// Kullanım: npm run record:okx -- --seconds 180
// OKX ham WS mesajlarını test/fixtures/okx/<kanal>.jsonl dosyalarına yazar (kanal başına en çok 50 satır).
import { mkdirSync, writeFileSync } from 'node:fs'

const MAX_LINES = 50
const SYMBOLS = ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']
const OUT_DIR = new URL('../test/fixtures/okx/', import.meta.url)

const argIdx = process.argv.indexOf('--seconds')
const seconds = argIdx >= 0 ? Number(process.argv[argIdx + 1]) : 180
if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('--seconds pozitif bir sayı olmalı')

const lines = new Map<string, string[]>()

function record(text: string): void {
  if (text === 'pong') return
  let msg: { arg?: { channel?: string }; event?: string; data?: unknown }
  try { msg = JSON.parse(text) } catch { return }
  if (msg.event || !msg.arg?.channel || !msg.data) return
  const arr = lines.get(msg.arg.channel) ?? []
  if (arr.length < MAX_LINES) arr.push(text)
  lines.set(msg.arg.channel, arr)
}

function connect(url: string, args: Record<string, string>[]): { close: () => void } {
  const ws = new WebSocket(url)
  let ping: ReturnType<typeof setInterval> | undefined
  ws.onopen = () => {
    ws.send(JSON.stringify({ op: 'subscribe', args }))
    ping = setInterval(() => ws.send('ping'), 20_000)
  }
  ws.onmessage = (e) => record(String(e.data))
  ws.onerror = () => console.error(`hata: ${url}`)
  return { close: () => { clearInterval(ping); ws.close() } }
}

const perSymbol = (channel: string) => SYMBOLS.map((instId) => ({ channel, instId }))
const pub = connect('wss://ws.okx.com/ws/v5/public', [
  ...perSymbol('tickers'), ...perSymbol('open-interest'), ...perSymbol('funding-rate'), ...perSymbol('trades'),
  { channel: 'liquidation-orders', instType: 'SWAP' },
])
const biz = connect('wss://ws.okx.com/ws/v5/business', perSymbol('candle1m'))

setTimeout(() => {
  pub.close(); biz.close()
  mkdirSync(OUT_DIR, { recursive: true })
  for (const [channel, arr] of lines) {
    writeFileSync(new URL(`${channel}.jsonl`, OUT_DIR), arr.join('\n') + '\n')
    console.log(`${channel}: ${arr.length} satır`)
  }
  if (lines.size === 0) console.log('hiç mesaj alınmadı')
  process.exit(0)
}, seconds * 1000)
