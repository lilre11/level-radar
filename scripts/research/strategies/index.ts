// Strateji kaydı: CLI --strategy adını buradan çözer.
import type { Strategy } from '../strategy.ts'
import type { TradeStrategy } from '../trades.ts'
import { alwaysLong } from './alwaysLong.ts'
import { breakout1h, breakout4h } from './breakout.ts'
import { seasonalityD, seasonalityH } from './seasonality.ts'
import { ethbtcM, ethbtcR } from './ethbtc.ts'
import { reversal } from './reversal.ts'
import { xsMomentum } from './xsmomentum.ts'
import { s1_1d, s1_4h } from './trend.ts'
import { s7Funding } from './funding.ts'
import { s8Breakout } from './s8-breakout.ts'
import { s9SmallTf } from './s9-small-tf.ts'
import { s10SweepFlow } from './s10-sweep-flow.ts'
import { s11Carry } from './s11-carry.ts'
import { s14Div } from './s14-div.ts'

export const STRATEGIES: Record<string, Strategy> = {
  [alwaysLong.name]: alwaysLong,
  [seasonalityH.name]: seasonalityH,
  [seasonalityD.name]: seasonalityD,
  [ethbtcM.name]: ethbtcM,
  [ethbtcR.name]: ethbtcR,
  [breakout1h.name]: breakout1h,
  [breakout4h.name]: breakout4h,
  [reversal.name]: reversal,
  [xsMomentum.name]: xsMomentum,
  [s1_4h.name]: s1_4h,
  [s1_1d.name]: s1_1d,
  [s7Funding.name]: s7Funding,
}

/** İşlem listesi stratejileri (trades.ts motoru). */
export const TRADE_STRATEGIES: Record<string, TradeStrategy> = {
  [s8Breakout.name]: s8Breakout,
  [s9SmallTf.name]: s9SmallTf,
  [s10SweepFlow.name]: s10SweepFlow,
  [s14Div.name]: s14Div,
}

/** İki bacaklı carry stratejileri (carry.ts simülatörü; S11). Varyantlar AO kıyaslarını (trial: false) içerir. */
export const CARRY_STRATEGIES: Record<string, typeof s11Carry> = {
  [s11Carry.name]: s11Carry,
}
