# UI direction (approved 2026-12-03)

Source: `docs/design/ui-draft.html` (tokens at the start of `<style>`). The user approved it on 2026-12-03.

## Feel
A calm but dense trading terminal that stays open on a second screen for long hours. The core principle is **color = data**: the shell (background, panels, buttons) stays gray; color appears only in level families, candle direction and connection states. Candles are deliberately muted (rising hollow, falling filled); the levels are what stands out. Warnings do not shout: offline and backfill are explained with a banner and a plain sentence. The layout follows the chart's direction: in the "Nearby levels" list, the levels above sit above the price row and the ones below sit under it.

## Color tokens (OKLCH)
| Token | Value | Use |
|---|---|---|
| `--bg` | `oklch(0.185 0.005 260)` | page |
| `--surface` | `oklch(0.215 0.006 260)` | panel, chart background |
| `--surface-2` / `-3` | `oklch(0.25 0.007 260)` / `oklch(0.29 0.008 260)` | input, hover / selected |
| `--border` / `-strong` | `oklch(0.32 0.008 260)` / `oklch(0.42 0.010 260)` | lines |
| `--text` / `-2` / `-3` | `oklch(0.945 0.004 260)` / `oklch(0.80 0.007 260)` / `oklch(0.68 0.009 260)` | text; even muted text is ≥ 4.5:1 on the surface |
| `--pos` / `--neg` | `oklch(0.78 0.12 165)` / `oklch(0.72 0.15 28)` | up/connected · down/disconnected (always with ▲▼/+− and text) |
| `--warn` | `oklch(0.84 0.12 85)` | reconnecting, backfill |
| `--accent` / `-strong` | `oklch(0.74 0.13 262)` / `oklch(0.52 0.17 262)` | selected tab, link / primary button (white text 5.6:1) |
| `--focus` | `oklch(0.80 0.11 262)` | 2 px focus ring, 2 px gap |
| `--candle-up` / `-down` | `oklch(0.72 0.06 195)` / `oklch(0.60 0.09 25)` | low-saturation candles |

## Level families
From the Okabe-Ito palette, adapted to the dark background; Okabe-Ito's dark blue was dropped so it does not get confused with the accent color, and a light gray was added for Manual.

| Family | Color | Token | Extra cue |
|---|---|---|---|
| Daily (PDH, PDL, DO) | sky blue | `oklch(0.78 0.11 235)` | — |
| Weekly (PWH, PWL, WO, Mon H/L) | orange | `oklch(0.80 0.155 72)` | — |
| Monthly/Yearly (PMH, PML, MO, YO) | reddish purple | `oklch(0.70 0.14 345)` | — |
| nPOC (D/W/M) | yellow | `oklch(0.93 0.17 106)` | — |
| VWAP (D/W) | bluish green | `oklch(0.62 0.12 168)` | dotted line (moving) |
| Value area (VAH, VAL) | vermilion | `oklch(0.66 0.17 38)` | — |
| Manual | light gray | `oklch(0.86 0.005 260)` | delete button |
| Zone (score ≥ 2) | neutral | `oklch(0.80 0.007 260)` | lightly filled band (dashed line at the edges) + "zone · N families" |

Color blindness: under protan, deutan and tritan simulation (Machado 2009) the OKLab difference between the two closest families is ≥ 0.08. All have ≥ 5:1 contrast on the surface. Color never carries information on its own: on the chart every line has a label, in the list there is a color square + label, and the family buttons have a name + count.

## Typography
- A single family, the system font: `"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, …`. For the NOTICE text, `ui-monospace, "Cascadia Mono", Consolas`.
- All numbers use `font-variant-numeric: tabular-nums`. English format: `60,828.7`, `+3.25%`, minus sign U+2212.
- Fixed rem scale (~1.125): 11 px axis/micro · 12 px meta/table header · 13 px body · 14 px control/price list · 16 px section heading · 20 px top bar price. Weights 400 / 500 / 600.

## Spacing, corners, motion
- Spacing scale (4 px base): 4 · 8 · 12 · 16 · 24 · 32 · 48.
- Corner radius: 4 px (button, input, chip) · 6 px (panel, popover). No round "pill" shapes are used.
- Transitions 160 ms, ease-out. Turned off when `prefers-reduced-motion` is on.

## Layout
- Desktop (1440×900): top bar 52 px; chart + 360 px right column; family buttons under the chart.
- Below 860 px, a single column: chart (≤ 460 px tall), families, nearby levels, add form.
- Times are TRT: Lightweight Charts does not know time zones, so candle times are shifted by +3 h.

## User decisions (2026-12-03)
- **Zones:** the area between two dashed lines is drawn as a lightly filled band (the "Zone fill" on state in the draft is the default).
- **Candles:** muted colors, rising candle hollow, falling filled (as in the draft).
- **Nearby levels list:** only zones within ±10% of the price are listed (at most 5 in each direction). Farther levels are still drawn on the chart.

## Signals page (approved 2026-12-04)

Reference draft: `docs/design/signals-draft.html` and `docs/design/signals-draft.png`. The draft was approved as drawn.

- **Tabs:** Panel · Signals · System and a Telegram connection indicator. The Alerts tab will be added later.
- **Top statistics:** a single strip instead of separate cards; it contains a split bar showing the outcome distribution.
- **Breakdown table:** n = number of decided signals. The 95% interval on the hit rate is shown by default. Rows with fewer than 100 decided signals are drawn muted ("small sample").
- **Detail drawer:** on screens 1360 px and wider it is a right column next to the list; on narrower screens it slides open over the page.
- **"Show unsent candidates" switch:** only adds candidate rows to the list. The statistics always count only sent signals.
- **"Position and fee" form:** stays at the bottom of the Signals page for now; it will move to the Alerts page once that is built.
- **Percentage and ratio rules:**
  - The API returns percentage values as 0–100.
  - TP1 % denominator = decided + timeout.
  - Hit rate = TP1 among the decided.
  - Ambiguous outcomes are not included in the decided; they count as −1R in the averages.
