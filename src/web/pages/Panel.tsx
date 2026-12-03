import { useEffect, useMemo, useRef, useState } from 'react'
import type { LevelFamily, LevelsPayload } from '../../shared/types.ts'
import { addManualLevel, deleteManualLevel, getLevels } from '../api.ts'
import { FAMILIES, readChartColors } from '../chart/colors.ts'
import { levelsToLines, zonesToBands, type EnabledFamilies, type LineColors } from '../chart/levelsToLines.ts'
import { Chart } from '../components/Chart.tsx'
import { NearbyLevels } from '../components/NearbyLevels.tsx'
import { instId, type Sym } from '../route.ts'
import type { StreamState } from '../useStream.ts'

interface Props {
  sym: Sym
  tickSz: number | null
  stream: StreamState
}

const ALL_ON: EnabledFamilies = { daily: true, weekly: true, monthly: true, npoc: true, vwap: true, va: true, manual: true }

export function Panel({ sym, tickSz, stream }: Props) {
  const id = instId(sym)
  const streamed = stream.levels[id]
  const [levels, setLevels] = useState<LevelsPayload | null>(null)
  // Aile anahtarları yalnızca görünümü süzer; sunucu ayarı değişmez.
  const [enabled, setEnabled] = useState<EnabledFamilies>(ALL_ON)
  const colors = useMemo<LineColors>(() => { const c = readChartColors(); return { ...c.family, zone: c.zone } }, [])

  const [levelsErr, setLevelsErr] = useState(false)
  const idRef = useRef(id)
  idRef.current = id

  // Akıştan gelen seviyeler en güncel olandır.
  useEffect(() => { if (streamed) { setLevels(streamed); setLevelsErr(false) } }, [streamed])
  useEffect(() => { setLevels(stream.levels[id] ?? null); setLevelsErr(false) }, [id]) // eslint-disable-line react-hooks/exhaustive-deps -- yalnızca sembol değişiminde
  // Akışta yoksa getir; başarısızsa akış yeniden bağlanınca (ya da akıştan seviye gelince) tekrar denenir.
  useEffect(() => {
    if (stream.levels[id] || !stream.connected) return
    let off = false
    getLevels(id)
      .then(p => { if (!off) { setLevels(p); setLevelsErr(false) } })
      .catch(() => { if (!off) setLevelsErr(true) })
    return () => { off = true }
  }, [id, stream.connected]) // eslint-disable-line react-hooks/exhaustive-deps -- akış seviyeleri ayrı etkiyle işlenir

  const payload = levels?.symbol === id ? levels : null
  const price = stream.prices[id]?.last ?? payload?.price ?? null

  const lines = useMemo(() => payload ? levelsToLines(payload, enabled, colors) : [], [payload, enabled, colors])
  const bands = useMemo(() => payload ? zonesToBands(payload, enabled) : [], [payload, enabled])
  const counts = useMemo(() => {
    const c = Object.fromEntries(FAMILIES.map(f => [f.id, 0])) as Record<LevelFamily, number>
    for (const l of payload?.levels ?? []) c[l.family]++
    return c
  }, [payload])

  // Ekleme/silme sonrası SSE'yi beklemeden yenile. Yenileme hatası işlemi başarısız saymaz (SSE yetişir);
  // eski sembolün yanıtı yeni sembolün seviyelerini ezmez.
  const refresh = () => {
    const forId = id
    getLevels(forId).then(p => { if (idRef.current === forId) setLevels(p) }).catch(() => { /* SSE yetişir */ })
  }

  async function add(p: number, label: string) {
    await addManualLevel(id, p, label.trim() || 'Manuel')
    setEnabled(e => ({ ...e, manual: true }))
    refresh()
  }
  async function del(levelId: string) {
    await deleteManualLevel(Number(levelId.slice(levelId.indexOf(':') + 1)))
    refresh()
  }

  if (tickSz === null) {
    return (
      <section className="page" role="tabpanel" id="page-panel" aria-labelledby="tab-panel">
        <h1 className="sr-only">Panel</h1>
        <p className="lv-empty">Veri yükleniyor…</p>
      </section>
    )
  }

  return (
    <section className="panel" role="tabpanel" id="page-panel" aria-labelledby="tab-panel">
      <h1 className="sr-only">Panel</h1>
      <Chart symbol={id} tickSz={tickSz} lines={lines} bands={bands} live={stream.lastCandle[id]} reloadKey={stream.catchupSeq} onAdd={add}>
        <div className="families" role="group" aria-labelledby="fam-title">
          <span className="families-title" id="fam-title">Seviye aileleri</span>
          {FAMILIES.map(f => (
            <button key={f.id} type="button" className="fam" aria-pressed={enabled[f.id]}
              style={{ '--fc': `var(--fam-${f.id})` } as React.CSSProperties}
              onClick={() => setEnabled(e => ({ ...e, [f.id]: !e[f.id] }))}>
              <span className="sw" aria-hidden="true" />
              <span className="lbl">{f.name}</span>
              <span className="cnt num">{counts[f.id]}</span>
            </button>
          ))}
        </div>
      </Chart>
      <NearbyLevels payload={payload} error={levelsErr} enabled={enabled} price={price} tickSz={tickSz} onAdd={add} onDelete={del} />
    </section>
  )
}
