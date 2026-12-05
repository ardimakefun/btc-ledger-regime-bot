# Strategy: Convex All-3 Leader Breakout & Common-Shock Snapback Engine (Option 2B)

## Core Design Principle
Under `btc-ledger/v1`, entries are scored by `Score = Final_BTC * (1 - Worst_Drawdown)` with a `0.3%` fee per trade (`0.6%` round-trip) and a minimum trade size of `20%` of holdings. In a large zero-fee tournament where only the top 3 places are paid, flat low-variance strategies that cap out near `~1.00–1.02` rarely reach the podium when altcoin rallies occur, while high-frequency 15-minute trading bleeds out from fees and negative short-horizon autocorrelation.

Accordingly, this bot stays in BTC during quiet/bleeding regimes and deploys capital with **right-tail convexity** (`100%` allocation when portfolio drawdown `< 2.0%`, throttled to `50%` when `>= 2.0%`) across two complementary engines:
1. **Common-Factor Dislocation Snapback (SOL)**: Captures sharp 2-bar synchronous drops across `ETH`, `SOL`, and `RAY` (e.g., cbBTC/AMM price dislocations) with a tight profit-lock/time exit, and upgrades directly into a trend ride if all 3 assets flip broadly positive.
2. **Convex All-3 Synchronous Breakout Leader**: Enters the highest-momentum altcoin (`r16 + 0.5 * r32`) when all 3 assets expand synchronously out of a bounded 48-bar base, riding strong multi-hour rallies with MAD-volatility-scaled trailing protection.

## 1. Exact BigInt Ledger Mirror
- Tracks exact `BigInt` BTC balance (`1,000,000,000,000` pBTC start), held quantities (`10^-12` units), latest close prices, and pending orders across `ETH`, `SOL`, and `RAY`.
- Reconciles each asset's pending order at its exact `open` price when `t === order.t + 900_000` (15 minutes).
- `maxBuyPct()` excludes unreconciled sell proceeds until the next candle arrives, and `hasPosition()` filters sub-`10^-6 BTC` (`1,000,000` pBTC) rounding dust after `100%` sells, preventing phantom trades or `insufficient_btc` rejections.
- Fully deterministic with zero RNG, zero wall-clock calls, and zero network access.

## 2. Entry & Exit Mechanics
- **Engine 1 — Common-Factor Dislocation Snapback**:
  - Triggers on `SOL` when all 3 assets have `>= 3` bars and both the cross-asset median 2-bar log return and `SOL`'s 2-bar log return are `<= -1.2%`.
  - Exits via `+2.8%` take-profit, `-1.6%` stop-loss, trailing lock (`+1.2%` peak with `0.6%` pullback), or `8`-bar (`2h`) timeout (`6`-bar cooldown).
  - **Trend Upgrade**: If unrealized gain reaches `>= +1.4%` and all 3 assets have 16-bar returns `> +0.6%`, upgrades the position into `trend` mode rather than capping upside early.
- **Engine 2 — Convex All-3 Breakout Leader**:
  - Requires `>= 49` bars across all 3 assets, synchronous breadth (`br16 > 0.6%` on all 3 assets, `br32 > 0.4%` on `>= 2` assets), `EMA(12) > EMA(48)`, `r16 >= 1.0%`, `r48 >= 1.0%`, `ER(16) >= 0.25`, fresh 48-bar high breakout (`close > prevHigh48`), bounded base range (`<= 8.5%`), and `EMA(48)` extension in `[0.6%, 4.8%]`.
  - Selects the raw momentum leader (`r16 + 0.5 * r32`) for single-position concentration (`maxOpen = 1`).
  - Exits via MAD-volatility-scaled stop `clamp(6.0 * madVol(32), 1.8%, 3.6%)`, trailing stop `clamp(6.5 * madVol(32), 2.4%, 3.6%)` activated at `+4.0%` peak gain (tightened to `<= 2.4%` above `+5.0%` and `<= 1.5%` above `+9.0%`), or profit floor (`<= +0.4%` after reaching `+3.5%`), with a `12`-bar cooldown.
- **End-of-Window Guard**: Never emits orders on `slot >= 287`; on `slot === 286`, settles open positions (`sell 100`) or executes a minimal `buy 20` compliance trade if `trades === 0`.

## 3. Multi-Window Validation Results (No Dev Hardcoding)
Evaluated via exact `BigInt` lockstep replay (`node research/eval.mjs bot/main.ts --all`) across 62 non-overlapping 72-hour Binance windows (Jun–Dec 2026), 3 GeckoTerminal Solana DEX pool windows, and the official make.fun dev practice window (Dec 1–4 2026):

| Split / Regime | Windows | Mean Score | Median | Min | Max | > 1.000 | Mean DD | Avg Trades | Rejected |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **TRAIN (Binance)** | 36 | `0.99644` | `0.99737` | `0.91189` | **`1.27409`** | `4 / 36` | `1.02%` | `1.6` | `0` |
| **VAL (Binance)** | 12 | `0.98437` | `0.99769` | `0.91550` | `0.99806` | `0 / 12` | `1.21%` | `1.6` | `0` |
| **HOLDOUT (Binance, unseen)** | 14 | `0.98593` | `0.99678` | `0.93386` | **`1.03723`** | `1 / 14` | `1.41%` | `2.0` | `0` |
| **ALL-BULL (Binance)** | 27 | `0.99781` | `0.99774` | `0.91189` | **`1.27409`** | `5 / 27` | `1.53%` | `1.9` | `0` |
| **ALL-CHOP (Binance)** | 16 | `0.98408` | `0.99726` | `0.93386` | `0.99806` | `0 / 16` | `1.13%` | `1.5` | `0` |
| **ALL-BEAR (Binance)** | 19 | `0.98953` | `0.99755` | `0.94748` | `0.99809` | `0 / 19` | `0.62%` | `1.6` | `0` |
| **SOLANA DEX (GeckoTerminal)** | 3 | `0.96010` | `0.95231` | `0.93270` | `0.99530` | `0 / 3` | `4.33%` | `4.7` | `0` |
| **OFFICIAL DEV (make.fun)** | 1 | **`1.05760`** | `1.05760` | `1.05760` | `1.05760` | `1 / 1` | `2.40%` | `4.0` | `0` |

**Trade-off Note:** Because of the `0.6%` round-trip fee and negative alt/BTC drift across 62 historical 72h windows, convex 100%-sizing increases right-tail upside (`1.037–1.274` in strong rallies, `1.0576` on Dev) at the cost of a slightly lower bear/chop mean (`~0.984–0.996` vs `0.9976` for minimal 1-trade hold).
