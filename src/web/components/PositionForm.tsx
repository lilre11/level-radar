import { useEffect, useState, type FormEvent } from 'react'
import { getPositionSettings, putPositionSettings } from '../api.ts'
import { formatDecimal, parseDecimal } from '../signalFormat.ts'

type Field = 'balance' | 'risk' | 'fee'
type Status = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string; field: Field | null }

/** Sunucu iletisinin başındaki sözcük hangi alanı işaret ediyor (satır içi vurgu için). */
function fieldOfMessage(m: string): Field | null {
  return m.startsWith('Bakiye') ? 'balance' : m.startsWith('Risk') ? 'risk' : m.startsWith('Ücret') ? 'fee' : null
}

/** Bakiye (USDT), risk ve ücret (taraf başına, %). Ücret ve risk Net R ile Telegram boyut satırını belirler; parametre sürümünü değiştirmez. */
export function PositionForm() {
  const [text, setText] = useState<Record<Field, string>>({ balance: '', risk: '', fee: '' })
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [loaded, setLoaded] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    getPositionSettings()
      .then(p => {
        if (cancelled) return
        setText({ balance: p.balance === null ? '' : formatDecimal(p.balance), risk: formatDecimal(p.riskPct), fee: formatDecimal(p.feePct) })
        setLoaded(true)
      })
      .catch(() => { if (!cancelled) setLoadFailed(true) })
    return () => { cancelled = true }
  }, [])

  const edit = (f: Field, v: string) => {
    setText(t => ({ ...t, [f]: v }))
    setStatus({ kind: 'idle' })
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const balance = text.balance.trim() === '' ? null : parseDecimal(text.balance)
    const riskPct = parseDecimal(text.risk)
    const feePct = parseDecimal(text.fee)
    if (text.balance.trim() !== '' && balance === null) return setStatus({ kind: 'error', message: 'Bakiye bir sayı olmalı (ör. 5.000)', field: 'balance' })
    if (riskPct === null) return setStatus({ kind: 'error', message: 'Risk bir sayı olmalı (ör. 1)', field: 'risk' })
    if (feePct === null) return setStatus({ kind: 'error', message: 'Ücret bir sayı olmalı (ör. 0,05)', field: 'fee' })
    setStatus({ kind: 'saving' })
    putPositionSettings({ balance, riskPct, feePct })
      .then(p => {
        setText({ balance: p.balance === null ? '' : formatDecimal(p.balance), risk: formatDecimal(p.riskPct), fee: formatDecimal(p.feePct) })
        setStatus({ kind: 'saved' })
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'Kaydedilemedi'
        setStatus({ kind: 'error', message, field: fieldOfMessage(message) })
      })
  }

  const invalid = (f: Field) => status.kind === 'error' && status.field === f
  const disabled = !loaded

  return (
    <section className="sec" aria-labelledby="h-pos" id="pos">
      <h2 id="h-pos">Pozisyon ve ücret</h2>
      <form className="sg-form" autoComplete="off" onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="pos-bal">Bakiye</label>
          <div className="unit">
            <input id="pos-bal" className="input num" inputMode="decimal" placeholder="ör. 5.000" disabled={disabled}
              value={text.balance} onChange={e => edit('balance', e.target.value)} aria-invalid={invalid('balance') || undefined} />
            <span>USDT</span>
          </div>
        </div>
        <div className="field">
          <label htmlFor="pos-risk">Risk / işlem</label>
          <div className="unit">
            <input id="pos-risk" className="input num" inputMode="decimal" placeholder="ör. 1" disabled={disabled}
              value={text.risk} onChange={e => edit('risk', e.target.value)} aria-invalid={invalid('risk') || undefined} />
            <span>%</span>
          </div>
        </div>
        <div className="field">
          <label htmlFor="pos-fee">Ücret / taraf</label>
          <div className="unit">
            <input id="pos-fee" className="input num" inputMode="decimal" placeholder="ör. 0,05" disabled={disabled}
              value={text.fee} onChange={e => edit('fee', e.target.value)} aria-invalid={invalid('fee') || undefined} />
            <span>%</span>
          </div>
        </div>
        <div className="sg-form-note">
          <p className="sg-hint">Net R bu ücretle hesaplanır (giriş + çıkış). Bakiye boşsa Telegram mesajında boyut satırı yazılmaz. Parametre sürümünü değiştirmez.</p>
          <div className="sg-form-actions">
            <button type="submit" className="btn btn-primary" disabled={disabled || status.kind === 'saving'}>
              {status.kind === 'saving' ? 'Kaydediliyor…' : 'Kaydet'}
            </button>
            {status.kind === 'saved' && <span className="sg-saved" role="status">Kaydedildi</span>}
            {status.kind === 'error' && <span className="field-error" role="alert">{status.message}</span>}
            {loadFailed && <span className="field-error" role="alert">Ayarlar alınamadı. Sunucu çalışıyor mu?</span>}
          </div>
        </div>
      </form>
    </section>
  )
}
