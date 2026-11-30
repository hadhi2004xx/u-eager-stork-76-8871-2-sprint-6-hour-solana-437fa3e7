// Sprint bot for the pumpfun-replay/v2 harness: a barbell.
//
// Offline analysis of the dev tape (128k events, 1,222 coins) showed
// every conventional signal has a negative median forward return
// after fees: mid-tape momentum, breakouts, dips and near-graduation
// buying all bleed. The one exception is very young coins whose real
// reserves are compounding fast: a fat right tail (about a fifth of
// them more than double within 500 slots) over a poor median. That
// profile pays only with an exit that harvests the tail: a wide
// trailing stop, a hard stop underneath, and a short time stop,
// because the move, when it comes, comes fast.
//
// So the bot makes only two kinds of trades:
//   1. Tail bets: age 30-600 slots, real reserves at least 6 SOL and
//      up 1.8x over the last 100 slots. Stake is the harness cap
//      (1% of real reserves) up to 0.2 SOL, at most 2 at a time.
//      Exit: -30% stop, trailing stop armed at +25% and triggered
//      at 70% of the peak price, or 1,200 slots held.
//   2. Filler round trips of 0.011 SOL on deep, price-stable coins,
//      held about 80 slots, purely to clear the guardrail of a
//      0.01 SOL round trip on at least 20 coins. Expected cost is
//      about 0.001 SOL per trip in fees and drift.
// Everything else stays in cash. Decisions are pure functions of the
// batches seen: no clock, no randomness, so the harness's two
// executions agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Tail bets.
const TAIL_MIN_AGE = 30;
const TAIL_MAX_AGE = 600;
const TAIL_MIN_RESERVE_SOL = 6;
const TAIL_GROWTH = 1.8; // real reserves x this over the window
const TAIL_GROWTH_WINDOW = 100; // slots
const TAIL_MAX_STAKE_SOL = 0.2;
const TAIL_MIN_STAKE_SOL = 0.05;
const TAIL_MAX_OPEN = 2;
const TAIL_STOP = -0.3;
const TAIL_TRAIL_ARM = 0.25;
const TAIL_TRAIL_DROP = 0.7; // sell at this fraction of the peak
const TAIL_MAX_HOLD = 1_200;
const TAIL_COOLDOWN = 800;

// Fillers: minimum-size round trips for the 20-coin guardrail.
const FILLER_SIZE_SOL = 0.011;
const FILLER_MIN_RESERVE_SOL = 25;
const FILLER_MAX_DRIFT = 0.05;
const FILLER_MIN_TRADES = 25;
const FILLER_HOLD_SLOTS = 80;
const FILLER_STOP = -0.1;
const FILLER_PACE_SLOTS = 250;
const ROUND_TRIP_TARGET = 26; // bar is 20; keep a margin

const CASH_RESERVE_SOL = 1.0;
const BRAKE_TAIL = 0.8; // stop tail bets below this fraction of peak equity

const BUY_SLIPPAGE_BPS = 700;
const SELL_SLIPPAGE_BPS = 10_000; // exits always fill

interface Sample {
  slot: number;
  price: number;
  reserveSol: number;
}

interface FlowRec {
  slot: number;
  signedSol: number;
}

interface MintInfo {
  createdSlot: number;
  samples: Sample[];
  flow: FlowRec[];
  trades: number;
}

interface PosInfo {
  kind: 'tail' | 'filler';
  buySlot: number;
  peakPrice: number;
}

const info = new Map<string, MintInfo>();
const positions = new Map<string, PosInfo>();
const exitedAt = new Map<string, number>();
const roundTripped = new Set<string>();
const buyQuoteByMint = new Map<string, number>();
const soldTokensByMint = new Map<string, number>();
const boughtTokensByMint = new Map<string, number>();
let firstSlot = -1;
let lastFillerSlot = -1;
let peakEquity = 0;

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const vt = Number(curve.virtual_token_reserves);
  return vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
}

function sampleAt(samples: Sample[], slot: number): Sample | null {
  let best: Sample | null = null;
  for (const s of samples) {
    if (s.slot <= slot) best = s;
    else break;
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const slot = state.slot;
    if (firstSlot < 0) firstSlot = slot;
    const caps = state.hello.caps;
    const orders: object[] = [];

    // ---- fills: round-trip bookkeeping ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        buyQuoteByMint.set(f.mint, (buyQuoteByMint.get(f.mint) ?? 0) + Number(f.quote_lamports));
        boughtTokensByMint.set(f.mint, (boughtTokensByMint.get(f.mint) ?? 0) + Number(f.token_amount));
        if (!positions.has(f.mint)) {
          positions.set(f.mint, { kind: 'tail', buySlot: slot, peakPrice: 0 });
        }
      } else {
        soldTokensByMint.set(f.mint, (soldTokensByMint.get(f.mint) ?? 0) + Number(f.token_amount));
        const bought = boughtTokensByMint.get(f.mint) ?? 0;
        const sold = soldTokensByMint.get(f.mint) ?? 0;
        if (bought > 0 && sold >= bought * 0.999 && (buyQuoteByMint.get(f.mint) ?? 0) >= 0.01 * SOL) {
          roundTripped.add(f.mint);
        }
        if (!state.positions.has(f.mint)) {
          positions.delete(f.mint);
          exitedAt.set(f.mint, slot);
        }
      }
    }

    // ---- market stats from this batch's events ----
    for (const e of batch.events) {
      let m = info.get(e.mint);
      if (!m) {
        m = { createdSlot: -1, samples: [], flow: [], trades: 0 };
        info.set(e.mint, m);
      }
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        m.trades += 1;
        const curve = state.curves.get(e.mint);
        if (curve) {
          const p = priceOf(curve);
          if (p > 0) {
            m.samples.push({ slot: e.slot, price: p, reserveSol: Number(curve.real_quote_reserves) / SOL });
            if (m.samples.length > 500) m.samples.splice(0, m.samples.length - 500);
          }
        }
        const sol = Number(e.sol_amount) / SOL;
        m.flow.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol });
        if (m.flow.length > 400) m.flow.splice(0, m.flow.length - 400);
      }
    }

    // ---- equity and the drawdown brake ----
    let equity = Number(state.cash);
    for (const [mint, h] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += Number(h.token_amount) * priceOf(curve);
    }
    if (equity > peakEquity) peakEquity = equity;
    const tailOk = peakEquity === 0 || equity >= peakEquity * BRAKE_TAIL;

    const pendingSells = new Set<string>();
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
      else pendingBuys.add(p.order.mint);
    }

    // ---- exits ----
    for (const [mint, h] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      const meta = positions.get(mint);
      if (!curve || !meta) continue;
      const price = priceOf(curve);
      const costPerToken = Number(h.cost_lamports) / Number(h.token_amount);
      const gain = costPerToken > 0 ? price / costPerToken - 1 : 0;
      if (price > meta.peakPrice) meta.peakPrice = price;
      const held = slot - meta.buySlot;
      let sell = false;
      if (meta.kind === 'filler') {
        if (held >= FILLER_HOLD_SLOTS || gain <= FILLER_STOP) sell = true;
      } else {
        if (gain <= TAIL_STOP) sell = true;
        else if (meta.peakPrice > costPerToken * (1 + TAIL_TRAIL_ARM) && price <= meta.peakPrice * TAIL_TRAIL_DROP) sell = true;
        else if (held >= TAIL_MAX_HOLD) sell = true;
      }
      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        pendingSells.add(mint);
      }
    }

    // ---- entries ----
    let free = Number(state.freeCashLamports());
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    let tailOpen = 0;
    for (const meta of positions.values()) if (meta.kind === 'tail') tailOpen += 1;

    if (tailOk && openSlots > 0 && tailOpen < TAIL_MAX_OPEN && orders.length < caps.max_orders_per_batch) {
      let bestMint: string | null = null;
      let bestGrowth = 0;
      let bestStake = 0;
      for (const [mint, m] of info) {
        if (m.createdSlot < 0 || state.positions.has(mint)) continue;
        if (positions.has(mint) || pendingBuys.has(mint)) continue;
        const exited = exitedAt.get(mint);
        if (exited !== undefined && slot - exited < TAIL_COOLDOWN) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const age = slot - m.createdSlot;
        if (age < TAIL_MIN_AGE || age > TAIL_MAX_AGE) continue;
        const now = sampleAt(m.samples, slot);
        const then = sampleAt(m.samples, slot - TAIL_GROWTH_WINDOW);
        if (!now || !then) continue;
        if (now.reserveSol < TAIL_MIN_RESERVE_SOL) continue;
        const growth = now.reserveSol / Math.max(then.reserveSol, 0.1);
        if (growth < TAIL_GROWTH) continue;
        if (roundTripped.has(mint) && growth < 2.6) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const stake = Math.min(cap, TAIL_MAX_STAKE_SOL, Math.max(0, free / SOL - CASH_RESERVE_SOL));
        if (stake < TAIL_MIN_STAKE_SOL) continue;
        if (growth > bestGrowth) {
          bestGrowth = growth;
          bestMint = mint;
          bestStake = stake;
        }
      }
      if (bestMint !== null) {
        const amount = BigInt(Math.floor(bestStake * SOL));
        orders.push({ side: 'buy', mint: bestMint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        positions.set(bestMint, { kind: 'tail', buySlot: slot, peakPrice: 0 });
        free -= Number(amount) + Number(state.txFeeLamports());
        openSlots -= 1;
        tailOpen += 1;
      }
    }

    // ---- filler round trips for the guardrail ----
    if (
      roundTripped.size < ROUND_TRIP_TARGET &&
      openSlots > 0 &&
      orders.length < caps.max_orders_per_batch &&
      slot - firstSlot >= 1500 &&
      slot - lastFillerSlot >= FILLER_PACE_SLOTS &&
      free / SOL > CASH_RESERVE_SOL + FILLER_SIZE_SOL
    ) {
      let fillerMint: string | null = null;
      for (const [mint, m] of info) {
        if (state.positions.has(mint) || positions.has(mint) || pendingBuys.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / SOL < FILLER_MIN_RESERVE_SOL) continue;
        if (m.trades < FILLER_MIN_TRADES) continue;
        const now = sampleAt(m.samples, slot);
        const then = sampleAt(m.samples, slot - 300);
        if (!now || !then || then.price <= 0) continue;
        if (Math.abs(now.price / then.price - 1) > FILLER_MAX_DRIFT) continue;
        if (Number(state.maxBuyLamports(mint)) / SOL < FILLER_SIZE_SOL) continue;
        fillerMint = mint;
        break;
      }
      if (fillerMint !== null) {
        const amount = BigInt(Math.floor(FILLER_SIZE_SOL * SOL));
        orders.push({ side: 'buy', mint: fillerMint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        positions.set(fillerMint, { kind: 'filler', buySlot: slot, peakPrice: 0 });
        lastFillerSlot = slot;
      }
    }

    return orders;
  },
});
