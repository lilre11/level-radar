import { useEffect, useState, type FormEvent } from 'react'
import { getPositionSettings, putPositionSettings } from '../api.ts'
import { formatDecimal, parseDecimal } from '../signalFormat.ts'

type Field = 'balance' | 'risk' | 'fee'
type Status = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string; field: Field | null }

/** Which field the leading word of the server message points to (for inline highlighting). */
function fieldOfMessage(m: string): Field | null {
  return m.startsWith('Balance') ? 'balance' : m.startsWith('Risk') ? 'risk' : m.startsWith('Fee') ? 'fee' : null
}

/** Balance (USDT), risk and fee (per side, %). Fee and risk determine net R and the Telegram size line; they do not change the parameter version. */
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
    if (text.balance.trim() !== '' && balance === null) return setStatus({ kind: 'error', message: 'Balance must be a number (e.g. 5,000)', field: 'balance' })
    if (riskPct === null) return setStatus({ kind: 'error', message: 'Risk must be a number (e.g. 1)', field: 'risk' })
    if (feePct === null) return setStatus({ kind: 'error', message: 'Fee must be a number (e.g. 0.05)', field: 'fee' })
    setStatus({ kind: 'saving' })
    putPositionSettings({ balance, riskPct, feePct })
      .then(p => {
        setText({ balance: p.balance === null ? '' : formatDecimal(p.balance), risk: formatDecimal(p.riskPct), fee: formatDecimal(p.feePct) })
        setStatus({ kind: 'saved' })
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'Could not save'
        setStatus({ kind: 'error', message, field: fieldOfMessage(message) })
      })
  }

  const invalid = (f: Field) => status.kind === 'error' && status.field === f
  const disabled = !loaded

  return (
    <section className="sec" aria-labelledby="h-pos" id="pos">
      <h2 id="h-pos">Position and fees</h2>
      <form className="sg-form" autoComplete="off" onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="pos-bal">Balance</label>
          <div className="unit">
            <input id="pos-bal" className="input num" inputMode="decimal" placeholder="e.g. 5,000" disabled={disabled}
              value={text.balance} onChange={e => edit('balance', e.target.value)} aria-invalid={invalid('balance') || undefined} />
            <span>USDT</span>
          </div>
        </div>
        <div className="field">
          <label htmlFor="pos-risk">Risk / trade</label>
          <div className="unit">
            <input id="pos-risk" className="input num" inputMode="decimal" placeholder="e.g. 1" disabled={disabled}
              value={text.risk} onChange={e => edit('risk', e.target.value)} aria-invalid={invalid('risk') || undefined} />
            <span>%</span>
          </div>
        </div>
        <div className="field">
          <label htmlFor="pos-fee">Fee / side</label>
          <div className="unit">
            <input id="pos-fee" className="input num" inputMode="decimal" placeholder="e.g. 0.05" disabled={disabled}
              value={text.fee} onChange={e => edit('fee', e.target.value)} aria-invalid={invalid('fee') || undefined} />
            <span>%</span>
          </div>
        </div>
        <div className="sg-form-note">
          <p className="sg-hint">Net R is computed with this fee (entry + exit). If the balance is empty, the Telegram message has no size line. It does not change the parameter version.</p>
          <div className="sg-form-actions">
            <button type="submit" className="btn btn-primary" disabled={disabled || status.kind === 'saving'}>
              {status.kind === 'saving' ? 'Saving…' : 'Save'}
            </button>
            {status.kind === 'saved' && <span className="sg-saved" role="status">Saved</span>}
            {status.kind === 'error' && <span className="field-error" role="alert">{status.message}</span>}
            {loadFailed && <span className="field-error" role="alert">Could not load settings. Is the server running?</span>}
          </div>
        </div>
      </form>
    </section>
  )
}
