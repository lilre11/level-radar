# Alert trade plan: forward test rules (2026-12-12)

*English translation of the original Turkish document; the rules and numbers are unchanged.*

This document fixes the rules of the trade plan added to the level touch alert, and how it will be evaluated, **before any code is written and before any new data is seen**. The rules do not change after the first commit of this document; if they change, the test starts over.

## Why

The rules were chosen on the 100 recorded alerts from 2026-12-07..11, with the results visible (about 11 trials). On that sample the result is +6.7R / 84 trades (+0.08R per trade), that is, about one standard error away from zero; in addition, S12 (2020–2025) found no edge in the same direction rule. So **there is no proven edge**; the only valid evidence is the alerts from here on.

## Rules

- **Direction:** the alert's direction hint. Normal touch: from below → Long, from above → Short. A retest flips the direction: retest from below → Short, retest from above → Long.
- **Entry:** the close of the touching 1m candle.
- **Target (TP):** the mid price of the next non-VWAP zone on the direction side (zones built with the VWAP family removed, `staticZones`). The zone must be strictly above (Long) or below (Short) the touched zone.
- **Stop (SL):** entry ∓ 2 × |TP − entry| (gain:risk = 0.5:1).
- **Fee cap:** fee R = 2 × fee% × entry / |entry − SL|; fee% is the `feePct` in the saved position settings (default 0.05%). If fee R > 0.1, no trade.
- **No-trade reasons:** no non-VWAP zone on the direction side; TP on the wrong side of the entry; fee R > 0.1.
- **Outcome:** starting from the 1m candles after the touching candle. If the candle's range reaches TP it is a win (+0.5R gross), if it reaches SL a loss (−1R gross); both in the same candle → loss. No time limit. Net R = gross R − fee R.

## Evaluation

- Only alerts generated after the commit in which these rules went live are counted. The alerts from 2026-12-07..11 are not counted.
- The evaluation is done once, **when 300 trades have resolved** (open trades are not counted, and are reported separately, marked to the last price).
- Main measure: mean net R per trade and the 95% confidence interval from resampling days (day-clustered bootstrap) (2000 resamples, fixed seed).
- **Pass:** mean net R > 0 **and** the lower end of the 95% interval > 0.
- Interim looks are not used for decisions; the rules are not changed according to interim results.
- Real fills, slippage and funding are not taken into account; even if it passes, these must be considered separately for live trading.
