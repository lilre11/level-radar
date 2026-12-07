import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { Signal } from '../../shared/signals.ts'
import type { InstrumentInfo } from '../../shared/types.ts'
import { getSignals, getSignalSettings, getSignalStats, type SignalStats } from '../api.ts'
import { PositionForm } from '../components/PositionForm.tsx'
import { SignalDrawer } from '../components/SignalDrawer.tsx'
import { BreakdownTable, SignalStatsStrip } from '../components/SignalStats.tsx'
import { SignalTable } from '../components/SignalTable.tsx'
import { SYMBOLS, type Sym } from '../route.ts'
import {
  applySignalEvent, DEFAULT_FILTER, matchesClientFilter, signalQuery, symbolShort, type SignalEvent, type SignalFilter,
} from '../signalFormat.ts'
import { onSignalEvent, type StreamState } from '../useStream.ts'

const PAGE_SIZE = 50
/** Art arda gelen olaylarda istatistik bir kez yenilenir. */
const STATS_DEBOUNCE_MS = 1500

const SCOPES: Array<{ id: SignalFilter['scope']; label: string }> = [{ id: 'all', label: 'Hepsi' }, { id: 'mine', label: 'Girdiklerim' }]

interface Props {
  stream: StreamState
  instruments: InstrumentInfo[]
  /** Seçili sinyal (`?sig=`); null = çekmece kapalı. */
  sig: number | null
  /** Seçimi değiştirir; sembol verilirse üst çubuk sembolü de ona geçer (Panel çizgileri doğru grafikte görünsün). */
  onSig: (sig: number | null, sym?: Sym) => void
  onShowOnPanel: (sig: number, sym: Sym) => void
}

const toSym = (instId: string): Sym | undefined => SYMBOLS.find(s => s === symbolShort(instId))

export function Signals({ stream, instruments, sig, onSig, onShowOnPanel }: Props) {
  const [filter, setFilter] = useState<SignalFilter>(DEFAULT_FILTER)
  /** Sunucudaki güncel parametre sürümü; okunana (ya da okunamayana) kadar liste ve istatistik yüklenmez. */
  const [currentVersion, setCurrentVersion] = useState<number | null>(null)
  const [ready, setReady] = useState(false)

  const [rows, setRows] = useState<Signal[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [listFailed, setListFailed] = useState(false)
  const [stats, setStats] = useState<SignalStats | null>(null)
  const [statsFailed, setStatsFailed] = useState(false)
  const [statsTick, setStatsTick] = useState(0)

  const listQuery = signalQuery(filter).toString()
  const statsQuery = signalQuery(filter, true).toString()

  // Güncel olay işleyicisi için son değerler.
  const filterRef = useRef(filter)
  filterRef.current = filter
  const hasMoreRef = useRef(hasMore)
  hasMoreRef.current = hasMore
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  // Liste yüklenirken gelen olaylar tamponlanır, yanıt gelince sırayla uygulanır.
  const bufferRef = useRef<SignalEvent[] | null>(null)
  const loadSeq = useRef(0)

  useEffect(() => {
    let cancelled = false
    getSignalSettings()
      .then(s => { if (!cancelled) { setCurrentVersion(s.paramVersion); setFilter(f => ({ ...f, version: s.paramVersion })) } })
      .catch(() => { /* sürüm okunamazsa tüm sürümler gösterilir */ })
      .finally(() => { if (!cancelled) setReady(true) })
    return () => { cancelled = true }
  }, [])

  // İlk sayfa: süzgeç değişince ve SSE yeniden bağlanınca (kaçan olaylar için) baştan yüklenir.
  useEffect(() => {
    if (!ready) return
    const seq = ++loadSeq.current
    bufferRef.current = []
    setLoading(true)
    getSignals(new URLSearchParams(listQuery), PAGE_SIZE)
      .then(page => {
        if (seq !== loadSeq.current) return
        const more = page.length === PAGE_SIZE
        const buffered = bufferRef.current ?? []
        bufferRef.current = null
        setRows(buffered.reduce((r, ev) => applySignalEvent(r, ev, filterRef.current, more), page))
        setHasMore(more)
        setListFailed(false)
        setLoading(false)
      })
      .catch(() => {
        if (seq !== loadSeq.current) return
        bufferRef.current = null
        setListFailed(true)
        setLoading(false)
      })
  }, [ready, listQuery, stream.catchupSeq])

  useEffect(() => {
    if (!ready) return
    let cancelled = false
    getSignalStats(new URLSearchParams(statsQuery))
      .then(s => { if (!cancelled) { setStats(s); setStatsFailed(false) } })
      .catch(() => { if (!cancelled) setStatsFailed(true) })
    return () => { cancelled = true }
  }, [ready, statsQuery, stream.catchupSeq, statsTick])

  // Canlı olaylar: yeni sinyal başa eklenir, durum değişimi yerinde işlenir; istatistik gecikmeli yenilenir.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = onSignalEvent(ev => {
      if (bufferRef.current) bufferRef.current.push(ev)
      else setRows(r => applySignalEvent(r, ev, filterRef.current, hasMoreRef.current))
      if (ev.signal.sent && !timer) timer = setTimeout(() => { timer = null; setStatsTick(t => t + 1) }, STATS_DEBOUNCE_MS)
    })
    return () => { off(); if (timer) clearTimeout(timer) }
  }, [])

  const patch = useCallback((p: Partial<SignalFilter>) => setFilter(f => ({ ...f, ...p })), [])

  const more = useCallback(() => {
    const last = rowsRef.current[rowsRef.current.length - 1]
    if (!last) return
    const seq = loadSeq.current
    setLoading(true)
    getSignals(new URLSearchParams(listQuery), PAGE_SIZE, last.id)
      .then(page => {
        if (seq !== loadSeq.current) return
        setRows(r => { const have = new Set(r.map(s => s.id)); return [...r, ...page.filter(s => !have.has(s.id))] })
        setHasMore(page.length === PAGE_SIZE)
        setLoading(false)
      })
      .catch(() => { if (seq === loadSeq.current) { setListFailed(true); setLoading(false) } })
  }, [listQuery])

  const visible = useMemo(() => rows.filter(s => matchesClientFilter(s, filter)), [rows, filter])
  const nSent = visible.filter(s => s.sent).length

  const select = useCallback((id: number) => onSig(id, toSym(rowsRef.current.find(r => r.id === id)?.symbol ?? '')), [onSig])
  const at = visible.findIndex(s => s.id === sig)
  const step = (d: -1 | 1) => { const n = visible[at + d]; if (n) select(n.id) }
  // Girdim/Geçtim değişince satır yerinde güncellenir (Girdiklerim kapsamında düşebilir) ve istatistik yenilenir.
  const marked = useCallback((s: Signal) => {
    setRows(r => applySignalEvent(r, { kind: 'new', signal: s }, filterRef.current, hasMoreRef.current))
    setStatsTick(t => t + 1)
  }, [])

  const scopeKeys = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    e.preventDefault()
    const group = e.currentTarget as HTMLElement
    patch({ scope: filter.scope === 'all' ? 'mine' : 'all' })
    queueMicrotask(() => group.querySelector<HTMLElement>('[tabindex="0"]')?.focus())
  }

  return (
    <section className={`page sg${sig !== null ? ' has-drawer' : ''}`} role="tabpanel" id="page-sinyaller" aria-labelledby="tab-sinyaller">
      <div className="sg-main">
        <p className="sg-legacy" role="note">
          <strong>Eski işlem sinyalleri.</strong> Bu strateji doğrulamayı geçemedi (bkz. docs/research altındaki sonuç raporları);
          yeni sinyal üretimi kapalı. Bu sayfa doğrulanmamış geçmiş kayıtları salt okunur gösterir; bunlara dayanarak işlem yapma.
        </p>
        <div className="sg-head">
          <div className="sg-title">
            <h1>Sinyaller</h1>
            <p>Saatler Türkiye saati (TSİ).</p>
          </div>
          <div className="sg-ctrls">
            <div className="seg" role="radiogroup" aria-label="Kapsam" onKeyDown={scopeKeys}>
              {SCOPES.map(s => (
                <button key={s.id} type="button" role="radio" aria-checked={filter.scope === s.id} tabIndex={filter.scope === s.id ? 0 : -1}
                  onClick={() => patch({ scope: s.id })}>{s.label}</button>
              ))}
            </div>
            <label className="sg-ctrl">Parametre sürümü
              <select className="input" value={filter.version === null ? 'all' : 'cur'} disabled={currentVersion === null}
                onChange={e => patch({ version: e.target.value === 'cur' ? currentVersion : null })}>
                {currentVersion !== null && <option value="cur">{`S${currentVersion} (şu anki)`}</option>}
                <option value="all">Tüm sürümler</option>
              </select>
            </label>
            <label className="switch">
              <input type="checkbox" checked={filter.showUnsent} onChange={e => patch({ showUnsent: e.target.checked })} />
              <span className="track" aria-hidden="true" />Gönderilmeyen adayları göster
            </label>
          </div>
        </div>

        <SignalStatsStrip totals={stats?.totals ?? null} failed={statsFailed} />
        <BreakdownTable stats={stats} />
        <SignalTable
          rows={visible} selectedId={sig} onSelect={select}
          filter={filter} onFilter={patch} nSent={nSent} nCandidates={visible.length - nSent}
          hasMore={hasMore} loading={loading} failed={listFailed} onMore={more}
        />
        <PositionForm />
      </div>
      {sig !== null && (
        <SignalDrawer
          id={sig} tickSzOf={symbol => instruments.find(i => i.instId === symbol)?.tickSz ?? null}
          onClose={() => onSig(null)}
          onPrev={at > 0 ? () => step(-1) : undefined}
          onNext={at >= 0 && at < visible.length - 1 ? () => step(1) : undefined}
          onShowOnPanel={s => { const sym = toSym(s.symbol); if (sym) onShowOnPanel(s.id, sym) }}
          onChange={marked}
        />
      )}
    </section>
  )
}
