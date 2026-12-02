// Dip ladder plus rhythm scalps on Coinbase Wrapped BTC, 1-minute bars,
// $1,000 of paper USDC, over a 4-hour live race.
//
// The race ranks plain net PnL over 240 unseen bars, but only for
// entries that clear two guardrails there: at least 20 filled trades and
// a max drawdown under 25%. Every buy must spend at least $100. The dev
// gate asks for a positive net PnL on the frozen 1,440-bar dev day. A
// full-size round trip costs about 26bps in fees, slippage and impact.
//
// The shape follows the bots that took the top five in the 2026-11-29
// running of this race: dip buyers and mean-reverters, minimal trend
// exposure, drawdowns under 1%. The winner made exactly the 20-trade
// minimum, so the trade count here is managed on purpose, not left to
// chance:
//
//   - Dip ladder (the earner): as the close stretches under the 1-hour
//     EMA, buy rungs at 60 / 110 / 170 / 240bps below the mean, sized
//     12 / 12 / 11 / 11% of equity, at most 85% total weight. Each lot is
//     sold at +80bps over its entry.
//   - Rhythm scalps (the metronome): when the close dips 35bps under
//     the 30-minute EMA and no scalp is open, buy a $105 lot; sell it at
//     +55bps or after 25 bars. If the order pace over the last 60 bars
//     falls behind what the 20-trade bar needs, the scalp threshold
//     loosens to 18bps and the target to +40bps until pace recovers.
//   - Trend core (the passenger): after the mean settles (bar 70), a
//     20%-of-equity sleeve above/below a 30bps band around the 1-hour
//     EMA. It keeps a real trend from running away from the book
//     without letting one bad hour ride a full-size position down.
//   - Drawdown brake: equity 5% under its peak trims the book to 15%
//     weight; 9% under flattens it, and re-entry waits for a 20-bar
//     reclaim of the mean. Both bite far before the 25% cliff.
//   - One buy per bar, fills reconciled from the position delta on the
//     next bar, so every lot's quantity is the quantity that actually
//     filled. A 6-bar cooldown follows every order.
import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_BUY = 105_000_000n; // $105 in micro-USDC: above the $100 floor
const RUNG_BPS = [60, 110, 170, 240];
const RUNG_W = [0.12, 0.12, 0.11, 0.11];
const MAX_WEIGHT = 0.85;
const RUNG_TP_BPS = 80;
const SCALP_DEV_BPS = 35;
const SCALP_DEV_LOOSE_BPS = 18;
const SCALP_TP_BPS = 55;
const SCALP_TP_LOOSE_BPS = 40;
const SCALP_MAX_BARS = 25;
const CORE_W = 0.20;
const CORE_BAND_BPS = 30;
const CORE_FROM_BAR = 70;
const LADDER_FROM_BAR = 45;
const DD_CUT = 0.05;
const DD_CUT_TARGET = 0.15;
const DD_FLAT = 0.09;
const RECLAIM_BARS = 20;
const COOLDOWN = 6;
const MAX_SLIPPAGE_BPS = 10_000;

interface Lot { kind: 'rung' | 'scalp' | 'core'; qty: bigint; entry: bigint; bar: number }

let ema = 0n;
let emaF = 0n;
let barsSeen = 0;
let lots: Lot[] = [];
let pending: { kind: Lot['kind']; entry: bigint } | null = null;
let prevQty = 0n;
let peakEquity = 0n;
let reclaimed = 0;
let lastAction = -1_000_000;
let orderBars: number[] = [];

function emaStep(prev: bigint, price: bigint, n: number): bigint {
  const k = 2 / (n + 1);
  return BigInt(Math.round(Number(prev) * (1 - k) + Number(price) * k));
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    const price = BigInt(bar.c);
    barsSeen += 1;
    if (barsSeen === 1) { ema = price; emaF = price; }
    ema = emaStep(ema, price, 60);
    emaF = emaStep(emaF, price, 30);

    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const pos = state.positions.get(SYMBOL);
    const posQty = pos ? pos.qty : 0n;
    const posVal = state.value(SYMBOL, posQty, price);
    const orders: { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number }[] = [];
    let acted = false;

    // Reconcile last bar's buy: the position delta is the filled qty.
    if (pending !== null) {
      const filled = posQty - prevQty;
      if (filled > 0n) lots.push({ kind: pending.kind, qty: filled, entry: pending.entry, bar: barsSeen - 1 });
      pending = null;
    }
    prevQty = posQty;

    const buy = (notional: bigint, kind: Lot['kind']) => {
      if (pending === null && notional >= MIN_BUY && state.cash >= notional) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        pending = { kind, entry: price };
        acted = true;
      }
    };
    const sellQty = (qty: bigint) => {
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        acted = true;
      }
    };

    const dd = peakEquity === 0n ? 0 : 1 - Number(equity) / Number(peakEquity);
    reclaimed = price >= ema ? reclaimed + 1 : 0;
    orderBars = orderBars.filter((b) => barsSeen - b <= 60);
    const paceLoose = orderBars.length < 4;

    // Brakes first: they ignore the cooldown and override everything.
    if (dd >= DD_FLAT && posQty > 0n) {
      sellQty(posQty);
      lots = [];
      if (acted) { lastAction = barsSeen; orderBars.push(barsSeen); }
      prevQty = 0n;
      return orders;
    }
    if (dd >= DD_CUT && posVal > 0n) {
      const target = (equity * BigInt(Math.round(DD_CUT_TARGET * 1000))) / 1000n;
      if (posVal > target) {
        // Trim oldest lots first (FIFO) and keep the rest tracked, so
        // later take-profits still sell the quantities that remain.
        let toSellVal = posVal - target;
        let soldQty = 0n;
        const remaining: Lot[] = [];
        for (const lot of lots) {
          if (toSellVal <= 0n) { remaining.push(lot); continue; }
          const lotVal = state.value(SYMBOL, lot.qty, price);
          if (lotVal <= toSellVal) {
            sellQty(lot.qty);
            soldQty += lot.qty;
            toSellVal -= lotVal;
          } else {
            const partQty = (lot.qty * toSellVal) / lotVal;
            sellQty(partQty);
            soldQty += partQty;
            remaining.push({ ...lot, qty: lot.qty - partQty });
            toSellVal = 0n;
          }
        }
        lots = remaining;
        if (acted) { lastAction = barsSeen; orderBars.push(barsSeen); prevQty = posQty - soldQty; }
        return orders;
      }
    }
    // After a flattening, stay out until the reclaim run completes.
    const flatRecently = peakEquity > equity && dd >= DD_FLAT - 0.001 && reclaimed < RECLAIM_BARS && posQty === 0n;

    // Lot exits: rung take-profits and scalp exits.
    const kept: Lot[] = [];
    let soldQty = 0n;
    for (const lot of lots) {
      let exit = false;
      if (lot.kind === 'rung' && price >= lot.entry + (lot.entry * BigInt(RUNG_TP_BPS)) / 10000n) exit = true;
      if (lot.kind === 'scalp') {
        const tp = paceLoose ? SCALP_TP_LOOSE_BPS : SCALP_TP_BPS;
        if (price >= lot.entry + (lot.entry * BigInt(tp)) / 10000n) exit = true;
        if (barsSeen - lot.bar >= SCALP_MAX_BARS) exit = true;
      }
      if (exit) { sellQty(lot.qty); soldQty += lot.qty; }
      else kept.push(lot);
    }
    lots = kept;
    if (acted) {
      lastAction = barsSeen;
      orderBars.push(barsSeen);
      prevQty = posQty - soldQty;
      return orders;
    }

    if (barsSeen - lastAction < COOLDOWN || flatRecently || state.warmingUp) return orders;

    const weight = equity === 0n ? 0 : Number(posVal) / Number(equity);
    const dipBps = ema === 0n ? 0 : Number(((ema - price) * 10000n) / ema);
    const scalpDevBps = emaF === 0n ? 0 : Number(((emaF - price) * 10000n) / emaF);
    const rungCount = lots.filter((l) => l.kind === 'rung').length;
    const hasScalp = lots.some((l) => l.kind === 'scalp');
    const hasCore = lots.some((l) => l.kind === 'core');

    // 1) Next ladder rung.
    if (barsSeen >= LADDER_FROM_BAR && rungCount < RUNG_BPS.length && dipBps >= RUNG_BPS[rungCount] && weight < MAX_WEIGHT - RUNG_W[rungCount] / 2) {
      const byWeight = (equity * BigInt(Math.round(RUNG_W[rungCount] * 1000))) / 1000n;
      buy(byWeight > MIN_BUY ? byWeight : MIN_BUY, 'rung');
    }
    // 2) Rhythm scalp.
    if (!acted && !hasScalp && scalpDevBps >= (paceLoose ? SCALP_DEV_LOOSE_BPS : SCALP_DEV_BPS) && weight < MAX_WEIGHT - 0.1) {
      buy(MIN_BUY, 'scalp');
    }
    // 3) Trend core sleeve.
    if (!acted && barsSeen >= CORE_FROM_BAR) {
      const bandUp = ema + (ema * BigInt(CORE_BAND_BPS)) / 10000n;
      const bandDn = ema - (ema * BigInt(CORE_BAND_BPS)) / 10000n;
      if (!hasCore && price > bandUp && weight < MAX_WEIGHT - CORE_W / 2) {
        const target = (equity * BigInt(Math.round(CORE_W * 1000))) / 1000n;
        buy(target > MIN_BUY ? target : MIN_BUY, 'core');
      } else if (hasCore && price < bandDn) {
        const core = lots.find((l) => l.kind === 'core');
        if (core) { sellQty(core.qty); lots = lots.filter((l) => l !== core); }
      }
    }

    if (acted) { lastAction = barsSeen; orderBars.push(barsSeen); }
    return orders;
  },
});
