// btc-ledger/v1 trading bot: Convex All-3 Leader Breakout & Common-Shock Snapback Engine (Option 2B)
// Deterministic, zero external dependencies, exact BigInt ledger mirror.

import * as readline from 'node:readline';

const PBTC = 10n ** 12n;
const QTY_UNIT = 10n ** 12n;
const BPS = 10_000n;
const FEE_BPS = 30n;
const STEP_MS = 15 * 60_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

interface CandleMsg {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
}

interface AssetState {
  closes: number[];
  entryPx: number;
  posPeak: number;
  barsIn: number;
  cooldown: number;
  stage: number;
  mode: 'trend' | 'snap' | null;
}

const HOLD: Decision = { action: 'hold' };

const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_UNIT;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;
const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

function isPositiveAsciiDigits(s: unknown): s is string {
  return typeof s === 'string' && /^[1-9][0-9]{0,19}$/.test(s);
}

function ema(vals: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let e = vals[0];
  for (let i = 1; i < vals.length; i++) {
    e = alpha * vals[i] + (1 - alpha) * e;
  }
  return e;
}

function madVol(closes: number[], lookback = 32): number {
  const n = closes.length;
  if (n < lookback + 1) return 0.002;
  const rets: number[] = [];
  for (let i = n - lookback; i < n; i++) {
    rets.push(Math.abs(Math.log(closes[i] / closes[i - 1])));
  }
  rets.sort((a, b) => a - b);
  return Math.max(0.001, rets[Math.floor(rets.length / 2)] * 1.4826);
}

function efficiencyRatio(closes: number[], lookback = 16): number {
  const n = closes.length;
  if (n < lookback + 1) return 0;
  const start = closes[n - 1 - lookback];
  const end = closes[n - 1];
  let path = 0;
  for (let i = n - lookback; i < n; i++) {
    path += Math.abs(closes[i] - closes[i - 1]);
  }
  return path > 0 ? Math.abs(end - start) / path : 0;
}

class LedgerBot {
  private btc: bigint = PBTC;
  private qty = new Map<string, bigint>();
  private latest = new Map<string, bigint>();
  private pending: PendingOrder[] = [];
  private toReconcile: PendingOrder[] = [];
  private firstT: number | null = null;
  private lastT: number | null = null;
  private trades = 0;
  private peakEq: bigint = PBTC;
  private states = new Map<string, AssetState>();

  private getState(asset: string): AssetState {
    let st = this.states.get(asset);
    if (!st) {
      st = {
        closes: [],
        entryPx: 0,
        posPeak: 0,
        barsIn: 0,
        cooldown: 0,
        stage: 0,
        mode: null,
      };
      this.states.set(asset, st);
    }
    return st;
  }

  private hasPosition(asset: string): boolean {
    const q = this.qty.get(asset) ?? 0n;
    if (q <= 0n) return false;
    const p = this.latest.get(asset);
    return p !== undefined && valueOf(q, p) >= 1_000_000n;
  }

  private equity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) {
      if (q > 0n) {
        const p = this.latest.get(a);
        if (p !== undefined) e += valueOf(q, p);
      }
    }
    return e;
  }

  private maxBuyPct(): number {
    const eq = this.equity();
    if (eq <= 0n) return 0;
    let waiting = 0n;
    for (const p of this.pending) if (p.side === 'buy') waiting += p.amount;
    for (const p of this.toReconcile) if (p.side === 'buy') waiting += p.amount;
    const avail = this.btc - waiting;
    if (avail <= 0n) return 0;
    const pct = Number((avail * 100n) / eq);
    return Math.min(100, pct);
  }

  private commit(asset: string, t: number, dec: Decision): Decision {
    if (dec.action === 'hold') return HOLD;
    let pct = Math.trunc(dec.pct);
    if (pct < 20 || pct > 100) return HOLD;
    const eq = this.equity();
    if (eq <= 0n) return HOLD;

    if (dec.action === 'buy') {
      let waiting = 0n;
      for (const p of this.pending) if (p.side === 'buy') waiting += p.amount;
      for (const p of this.toReconcile) if (p.side === 'buy') waiting += p.amount;
      const avail = this.btc - waiting;
      let want = (eq * BigInt(pct)) / 100n;
      if (want > avail) {
        const safePct = Math.min(100, Number((avail * 100n) / eq));
        if (safePct < 20) return HOLD;
        pct = safePct;
        want = (eq * BigInt(pct)) / 100n;
      }
      if (want <= 0n) return HOLD;
      this.pending.push({ asset, side: 'buy', amount: want, t });
      return { action: 'buy', pct };
    }

    let selling = 0n;
    for (const p of this.pending) if (p.side === 'sell' && p.asset === asset) selling += p.amount;
    for (const p of this.toReconcile) if (p.side === 'sell' && p.asset === asset) selling += p.amount;
    const held = this.qty.get(asset) ?? 0n;
    const left = held - selling;
    if (left <= 0n) return HOLD;
    const cPrice = this.latest.get(asset);
    if (cPrice === undefined || cPrice <= 0n) return HOLD;
    const want = (eq * BigInt(pct)) / 100n;
    const q = (want * QTY_UNIT) / cPrice;
    if (q === 0n) return HOLD;
    this.pending.push({ asset, side: 'sell', amount: q >= left ? left : q, t });
    return { action: 'sell', pct };
  }

  private onCandleStart(asset: string, t: number, oBig: bigint, cBig: bigint): number {
    if (this.firstT === null) this.firstT = t;
    if (t !== this.lastT) {
      if (this.lastT !== null) {
        const eq = this.equity();
        if (eq > this.peakEq) this.peakEq = eq;
        this.toReconcile = this.pending.filter((p) => t === p.t + STEP_MS);
        this.pending = [];
      }
      this.lastT = t;
      for (const st of this.states.values()) {
        if (st.cooldown > 0) st.cooldown -= 1;
      }
    }

    const oNum = Number(oBig) / 1e12;
    const cNum = Number(cBig) / 1e12;
    const st = this.getState(asset);

    // Reconcile pending order for this asset at its exact next open
    const remaining: PendingOrder[] = [];
    for (const p of this.toReconcile) {
      if (p.asset === asset) {
        if (p.side === 'buy') {
          const q = (afterFee(p.amount) * QTY_UNIT) / oBig;
          if (q > 0n) {
            this.btc -= p.amount;
            const prevQ = this.qty.get(asset) ?? 0n;
            if (prevQ === 0n) {
              st.entryPx = oNum;
              st.posPeak = oNum;
              st.barsIn = 0;
            } else {
              const totalQ = Number(prevQ + q);
              st.entryPx = (st.entryPx * Number(prevQ) + oNum * Number(q)) / totalQ;
            }
            this.qty.set(asset, prevQ + q);
            this.trades += 1;
          }
        } else {
          const gross = valueOf(p.amount, oBig);
          this.btc += afterFee(gross);
          const prevQ = this.qty.get(asset) ?? 0n;
          const nextQ = prevQ - p.amount;
          this.qty.set(asset, nextQ);
          this.trades += 1;
          if (nextQ <= 0n || valueOf(nextQ, oBig) < 1_000_000n) {
            st.entryPx = 0;
            st.posPeak = 0;
            st.barsIn = 0;
            st.stage = 0;
            st.mode = null;
          }
        }
      } else {
        remaining.push(p);
      }
    }
    this.toReconcile = remaining;

    this.latest.set(asset, cBig);
    st.closes.push(cNum);

    if (this.hasPosition(asset)) {
      if (cNum > st.posPeak) st.posPeak = cNum;
      st.barsIn += 1;
    }

    return Math.round((t - this.firstT) / STEP_MS);
  }

  private openPositionsCount(): number {
    let n = 0;
    for (const a of ASSETS) {
      const held = this.hasPosition(a);
      const pendBuy = this.pending.some((p) => p.asset === a && p.side === 'buy') ||
        this.toReconcile.some((p) => p.asset === a && p.side === 'buy');
      if (held || pendBuy) n += 1;
    }
    return n;
  }

  private crossRegime(): { br16Count: number; br32Count: number; bestAsset: string } {
    let br16Count = 0;
    let br32Count = 0;
    let bestAsset = 'ETH';
    let bestScore = -1e9;

    for (const a of ASSETS) {
      const st = this.states.get(a);
      if (!st || st.closes.length < 49) continue;
      const cs = st.closes;
      const n = cs.length;
      const r16 = cs[n - 1] / cs[n - 17] - 1;
      const r32 = cs[n - 1] / cs[n - 33] - 1;
      if (r16 > 0.006) br16Count += 1;
      if (r32 > 0.004) br32Count += 1;
      // Raw convex leadership rank: selects the strongest surging alt directly
      const score = r16 + 0.5 * r32;
      if (score > bestScore) {
        bestScore = score;
        bestAsset = a;
      }
    }
    return { br16Count, br32Count, bestAsset };
  }

  public decide(rawLine: string): Decision {
    let msg: CandleMsg;
    try {
      msg = JSON.parse(rawLine) as CandleMsg;
    } catch {
      return HOLD;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return HOLD;
    const { asset, t, open, high, low, close } = msg;
    if (typeof asset !== 'string' || typeof t !== 'number' || !Number.isInteger(t)) return HOLD;
    if (!isPositiveAsciiDigits(open) || !isPositiveAsciiDigits(high) || !isPositiveAsciiDigits(low) || !isPositiveAsciiDigits(close)) {
      return HOLD;
    }

    const oBig = BigInt(open);
    const cBig = BigInt(close);
    const slot = this.onCandleStart(asset, t, oBig, cBig);
    const st = this.getState(asset);
    const hc = st.closes;
    const curPx = hc[hc.length - 1];
    const isHeld = this.hasPosition(asset);

    // Never emit buy/sell on the final step (slot >= 287); decisions there are rejected as after_end
    if (slot >= 287) return HOLD;

    // Second-to-last step (slot 286): guarantee minimum 1 filled trade and settle open positions cleanly at 287 open
    if (slot === 286) {
      const hasPendingBuy = this.pending.some((p) => p.side === 'buy') || this.toReconcile.some((p) => p.side === 'buy');
      if (this.trades === 0 && !hasPendingBuy && !isHeld) {
        return this.commit(asset, t, { action: 'buy', pct: 20 });
      }
      if (isHeld) {
        return this.commit(asset, t, { action: 'sell', pct: 100 });
      }
      return HOLD;
    }

    const eqNow = this.equity();
    const curDd = this.peakEq > 0n ? Number(this.peakEq - eqNow) / Number(this.peakEq) : 0;
    const sig = madVol(hc, 32);

    // 1. Manage existing open position: snapback TP/upgrade or MAD-vol trend trailing stop
    if (isHeld) {
      const gain = (curPx - st.entryPx) / st.entryPx;
      const pkGain = (st.posPeak - st.entryPx) / st.entryPx;
      const ddFromPeak = (st.posPeak - curPx) / st.posPeak;

      if (st.mode === 'snap') {
        // Upgrade snapback into a trend ride if all 3 assets flip broadly positive
        const allReady = ASSETS.every((sym) => (this.states.get(sym)?.closes.length ?? 0) >= 17);
        if (gain >= 0.014 && allReady) {
          let up16 = 0;
          for (const sym of ASSETS) {
            const cs = this.states.get(sym)!.closes;
            if (cs[cs.length - 1] / cs[cs.length - 17] - 1 > 0.006) up16 += 1;
          }
          if (up16 >= 3) {
            st.mode = 'trend';
            st.stage = 2;
            return HOLD;
          }
        }
        if (gain >= 0.028 || gain <= -0.016 || (pkGain >= 0.012 && ddFromPeak >= 0.006) || st.barsIn >= 8) {
          st.cooldown = 6;
          return this.commit(asset, t, { action: 'sell', pct: 100 });
        }
        return HOLD;
      }

      const sl = clamp(6.0 * sig, 0.018, 0.036);
      let tr = clamp(6.5 * sig, 0.024, 0.036);
      if (pkGain >= 0.09) tr = Math.min(tr, 0.015);
      else if (pkGain >= 0.05) tr = Math.min(tr, 0.024);

      if (pkGain >= 0.035 && gain <= 0.004) {
        st.cooldown = 12;
        return this.commit(asset, t, { action: 'sell', pct: 100 });
      }
      if (gain <= -sl || (pkGain >= 0.040 && ddFromPeak >= tr)) {
        st.cooldown = 12;
        return this.commit(asset, t, { action: 'sell', pct: 100 });
      }
      return HOLD;
    }

    // 2. Entry checks (single high-conviction position at a time)
    if (st.cooldown > 0) return HOLD;
    if (this.openPositionsCount() >= 1) return HOLD;

    const maxAvail = this.maxBuyPct();
    if (maxAvail < 20) return HOLD;

    // Engine 1: Common-Factor Dislocation Snapback (2-bar median drop <= -1.2% across ETH/SOL/RAY, enter SOL)
    if (asset === 'SOL' && ASSETS.every((sym) => (this.states.get(sym)?.closes.length ?? 0) >= 3)) {
      const r2: number[] = [];
      let solR2 = 0;
      for (const sym of ASSETS) {
        const cs = this.states.get(sym)!.closes;
        const valR2 = Math.log(cs[cs.length - 1] / cs[cs.length - 3]);
        r2.push(valR2);
        if (sym === 'SOL') solR2 = valR2;
      }
      r2.sort((a, b) => a - b);
      const med2 = r2[1];
      if (med2 <= -0.012 && solR2 <= -0.012) {
        const targetPct = curDd >= 0.020 ? 50 : 100;
        const sz = Math.min(targetPct, maxAvail);
        if (sz >= 20) {
          st.mode = 'snap';
          st.stage = 1;
          return this.commit(asset, t, { action: 'buy', pct: sz });
        }
      }
    }

    // Engine 2: Convex All-3 Synchronous Breakout Leader
    if (ASSETS.every((sym) => (this.states.get(sym)?.closes.length ?? 0) >= 49)) {
      const n = hc.length;
      const e12 = ema(hc.slice(-36), 12);
      const e48 = ema(hc.slice(-48), 48);
      const r16 = curPx / hc[n - 17] - 1;
      const r48 = curPx / hc[n - 49] - 1;

      let prevHigh48 = 0;
      let baseLow48 = Infinity;
      for (let i = n - 49; i < n - 1; i++) {
        if (hc[i] > prevHigh48) prevHigh48 = hc[i];
        if (hc[i] < baseLow48) baseLow48 = hc[i];
      }
      const baseRange = baseLow48 > 0 ? (prevHigh48 - baseLow48) / baseLow48 : 1;
      const extFromE48 = e48 > 0 ? (curPx - e48) / e48 : 0;
      const er16 = efficiencyRatio(hc, 16);
      const regime = this.crossRegime();

      const isBreakout = curPx > prevHigh48;
      const freshExt = extFromE48 >= 0.006 && extFromE48 <= 0.048;
      const baseOk = baseRange <= 0.085;
      const broadOk = regime.br16Count >= 3 && regime.br32Count >= 2;

      if (
        asset === regime.bestAsset &&
        broadOk &&
        isBreakout &&
        freshExt &&
        baseOk &&
        e12 > e48 &&
        r16 >= 0.010 &&
        r48 >= 0.010 &&
        er16 >= 0.25
      ) {
        const targetPct = curDd >= 0.020 ? 50 : 100;
        const sz = Math.min(targetPct, maxAvail);
        if (sz >= 20) {
          st.mode = 'trend';
          st.stage = 1;
          return this.commit(asset, t, { action: 'buy', pct: sz });
        }
      }
    }

    return HOLD;
  }
}

function main(): void {
  const bot = new LedgerBot();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line: string) => {
    const decision = bot.decide(line);
    process.stdout.write(JSON.stringify(decision) + '\n');
  });
}

main();
