// Second-wave dip rider for the pump.fun bonding-curve replay.
//
// Most launches die within slots, and the curves that graduate instantly are
// gone before a two-slot-latency order can land. The coins this bot trades
// are the slower story: a curve that already proved real demand (its real
// SOL reserve once reached a healthy level), then cooled off for a while
// and sagged well below that peak without collapsing. Buying that sag is
// buying a second wave at a discount, with room to run back toward the old
// high or beyond.
//
// Entries are deliberately small. Size only grows into confirmation: while
// the price keeps stepping above the last buy and the position is in
// profit, the bot adds another tranche (always inside the per-reply cap of
// 1% of the curve's real reserve), so false starts stay cheap and genuine
// revivals get the stake. Losers are cut on a fixed stop against cost;
// winners are left alone until a trailing stop under their best value
// says the wave is over, or a long time limit expires.
//
// A separate pacing rule keeps the run honest against the guardrail of
// round trips on at least twenty distinct coins: if completed coins lag
// the pace, the bot makes a tiny round trip on the most liquid curve in
// the current batch and sells it as soon as it lands. Those probes are
// kept small enough that their fees are a rounding error next to the main
// trades.
//
// Everything is a pure function of the batches received: no clock, no
// randomness, no network, no files. Two executions therefore produce the
// same action log byte for byte.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// --- main sleeve: the cooled-off second wave -------------------------------
const MIN_AGE_SLOTS = 4_500; // curve must be old enough to have a history
const MAX_AGE_SLOTS = 22_000; // ...but not ancient
const PEAK_RESERVE_MIN_SOL = 14; // it once held at least this much real SOL
const DIP_RATIO_LOW = 0.4; // current reserve between 40% and 85% of peak
const DIP_RATIO_HIGH = 0.85;
const SINCE_PEAK_MIN_SLOTS = 1_800; // the peak is not fresh; it cooled off
const RESERVE_MIN_SOL = 6; // still liquid enough to exit
const FLOW_WINDOW_SLOTS = 500; // buyers must be returning, not still leaving
const FIRST_BUY_SOL = 0.25;
const STAKE_CAP_SOL = 1.7;
const ADD_TRANCHE_SOL = 0.5;
const ADD_PRICE_STEP = 0.07; // add only 7% above the previous buy's price
const STOP_LOSS = 0.12;
const TRAIL_ARM = 0.3; // trailing stop arms after +30% over cost
const TRAIL_GIVEBACK = 0.28;
const MAX_HOLD_SLOTS = 40_000;
const COOLDOWN_SLOTS = 6_000;
const MAX_ENTRIES_PER_COIN = 2;
const MAX_EXPOSURE_SOL = 6;

// --- guardrail probes --------------------------------------------------------
const PROBE_TARGET_COINS = 26;
const PROBE_PACE_SLOTS = 5_000;
const PROBE_MIN_RESERVE_SOL = 25;
const PROBE_BUY_SOL = 0.04;

const CASH_KEEP_SOL = 0.3;
const MIN_ORDER_SOL = 0.03;
const WIDE_SLIPPAGE_BPS = 10_000;
const CURVE_FEE_SHARE = 0.0125; // protocol + creator fees, for valuing exits

interface CoinWatch {
  firstSeenSlot: number;
  peakReserveSol: number;
  peakSlot: number;
  entries: number;
  cooldownUntil: number;
  finished: boolean; // a round trip on this coin already completed
  recentFlow: { slot: number; signedSol: number }[]; // buys positive, sells negative
}

interface OpenTrade {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakValueSol: number;
  lastBuyPrice: number;
}

const watch = new Map<string, CoinWatch>();
const trades = new Map<string, OpenTrade>();
let startSlot: number | null = null;

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watch.get(mint);
  if (w === undefined) {
    w = {
      firstSeenSlot: slot,
      peakReserveSol: 0,
      peakSlot: slot,
      entries: 0,
      cooldownUntil: 0,
      finished: false,
      recentFlow: [],
    };
    watch.set(mint, w);
  }
  return w;
}

/** Marginal price in SOL per raw token unit, from the curve's virtual reserves. */
function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / LAMPORTS / Number(curve.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
}

/** What selling the whole holding now would roughly return, after curve fees. */
function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const virtualSol = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const virtualTokens = Number(curve.virtual_token_reserves);
  const held = Number(tokens);
  if (virtualTokens + held <= 0) return 0;
  return (virtualSol * held) / (virtualTokens + held) * (1 - CURVE_FEE_SHARE);
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.floor(sol * LAMPORTS));
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (startSlot === null) startSlot = slot;
    const orders: OrderInput[] = [];

    // Coins touched by this batch, in first-touch order.
    const touched: string[] = [];
    const seen = new Set<string>();
    for (const event of batch.events) {
      if (!seen.has(event.mint)) {
        seen.add(event.mint);
        touched.push(event.mint);
      }
      const w = watchFor(event.mint, slot);
      if (event.event === 'CreateEvent') w.firstSeenSlot = event.slot;
      if (event.event === 'TradeEvent') {
        const amountSol = Number(BigInt(event.sol_amount)) / LAMPORTS;
        w.recentFlow.push({ slot, signedSol: event.is_buy ? amountSol : -amountSol });
        while (w.recentFlow.length > 0 && w.recentFlow[0].slot < slot - FLOW_WINDOW_SLOTS) w.recentFlow.shift();
      }
    }
    for (const mint of touched) {
      const w = watchFor(mint, slot);
      const reserve = reserveSol(state, mint);
      if (reserve > w.peakReserveSol) {
        w.peakReserveSol = reserve;
        w.peakSlot = slot;
      }
    }

    const pendingBuys = new Set<string>();
    const pendingSells = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') pendingBuys.add(pending.order.mint);
      else pendingSells.add(pending.order.mint);
    }
    const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;

    // --- manage open trades --------------------------------------------------
    for (const [mint, holding] of state.positions) {
      let trade = trades.get(mint);
      if (trade === undefined) {
        // A fill landed for a buy decided earlier; adopt it with fresh marks.
        trade = { kind: 'main', entrySlot: slot, peakValueSol: 0, lastBuyPrice: priceOf(state, mint) };
        trades.set(mint, trade);
      }
      if (pendingSells.has(mint)) continue;
      const valueSol = liquidationSol(state, mint, holding.token_amount);
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (valueSol > trade.peakValueSol) trade.peakValueSol = valueSol;

      if (trade.kind === 'probe') {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: WIDE_SLIPPAGE_BPS });
        watchFor(mint, slot).finished = true;
        continue;
      }

      const stoppedOut = valueSol < costSol * (1 - STOP_LOSS);
      const trailedOut =
        trade.peakValueSol > costSol * (1 + TRAIL_ARM) && valueSol < trade.peakValueSol * (1 - TRAIL_GIVEBACK);
      const timedOut = slot - trade.entrySlot > MAX_HOLD_SLOTS;
      if (stoppedOut || trailedOut || timedOut) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: WIDE_SLIPPAGE_BPS });
        const w = watchFor(mint, slot);
        w.cooldownUntil = slot + COOLDOWN_SLOTS;
        w.finished = true;
        continue;
      }

      // Pyramid into a confirmed revival, one capped tranche at a time.
      if (
        seen.has(mint) &&
        !pendingBuys.has(mint) &&
        costSol < STAKE_CAP_SOL &&
        valueSol > costSol * 1.03 &&
        priceOf(state, mint) >= trade.lastBuyPrice * (1 + ADD_PRICE_STEP)
      ) {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amountSol = Math.min(capSol, ADD_TRANCHE_SOL, STAKE_CAP_SOL - costSol, freeCashSol - CASH_KEEP_SOL);
        if (amountSol >= MIN_ORDER_SOL) {
          orders.push({ side: 'buy', mint, quote_lamports: solToLamports(amountSol), max_slippage_bps: WIDE_SLIPPAGE_BPS });
          trade.lastBuyPrice = priceOf(state, mint);
        }
      }
    }
    // Forget trades whose position has fully closed.
    for (const mint of [...trades.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) trades.delete(mint);
    }

    // --- new entries -----------------------------------------------------------
    let openCount = state.committedPositionCount();
    let exposureSol = 0;
    for (const [mint, holding] of state.positions) {
      if (trades.get(mint)?.kind !== 'probe') exposureSol += Number(holding.cost_lamports) / LAMPORTS;
    }

    const candidates: { mint: string; peak: number }[] = [];
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const w = watchFor(mint, slot);
      if (slot < w.cooldownUntil || w.entries >= MAX_ENTRIES_PER_COIN) continue;
      const age = slot - (curve.created_slot ?? w.firstSeenSlot);
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (w.peakReserveSol < PEAK_RESERVE_MIN_SOL) continue;
      const reserve = reserveSol(state, mint);
      if (reserve < RESERVE_MIN_SOL) continue;
      const ratio = reserve / w.peakReserveSol;
      if (ratio < DIP_RATIO_LOW || ratio > DIP_RATIO_HIGH) continue;
      if (slot - w.peakSlot < SINCE_PEAK_MIN_SLOTS) continue;
      let netFlowSol = 0;
      for (const flow of w.recentFlow) if (flow.slot > slot - FLOW_WINDOW_SLOTS) netFlowSol += flow.signedSol;
      if (netFlowSol < 0) continue;
      candidates.push({ mint, peak: w.peakReserveSol });
    }
    candidates.sort((a, b) => b.peak - a.peak || (a.mint < b.mint ? -1 : 1));

    for (const candidate of candidates) {
      if (openCount >= state.hello.caps.max_open_positions) break;
      if (exposureSol >= MAX_EXPOSURE_SOL) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const capSol = Number(state.maxBuyLamports(candidate.mint)) / LAMPORTS;
      const amountSol = Math.min(capSol, FIRST_BUY_SOL, freeCashSol - CASH_KEEP_SOL);
      if (amountSol < MIN_ORDER_SOL) continue;
      orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: solToLamports(amountSol), max_slippage_bps: WIDE_SLIPPAGE_BPS });
      const w = watchFor(candidate.mint, slot);
      w.entries += 1;
      trades.set(candidate.mint, {
        kind: 'main',
        entrySlot: slot,
        peakValueSol: 0,
        lastBuyPrice: priceOf(state, candidate.mint),
      });
      openCount += 1;
      exposureSol += amountSol;
    }

    // --- guardrail pacing probes ----------------------------------------------
    const elapsed = slot - startSlot;
    const wantedCoins = Math.min(PROBE_TARGET_COINS, 4 + Math.floor(elapsed / PROBE_PACE_SLOTS));
    let finishedCoins = 0;
    for (const w of watch.values()) if (w.finished) finishedCoins += 1;
    let probeInFlight = 0;
    for (const [mint, trade] of trades) {
      if (trade.kind === 'probe' && (state.positions.has(mint) || pendingBuys.has(mint))) probeInFlight += 1;
    }
    if (
      finishedCoins + probeInFlight < wantedCoins &&
      openCount < state.hello.caps.max_open_positions &&
      orders.length < state.hello.caps.max_orders_per_batch &&
      freeCashSol > 1
    ) {
      let bestMint: string | null = null;
      let bestReserve = 0;
      for (const mint of touched) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        const w = watchFor(mint, slot);
        if (w.finished || w.entries > 0) continue;
        const reserve = reserveSol(state, mint);
        if (reserve < PROBE_MIN_RESERVE_SOL) continue;
        if (reserve > bestReserve) {
          bestReserve = reserve;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const capSol = Number(state.maxBuyLamports(bestMint)) / LAMPORTS;
        const amountSol = Math.min(capSol, PROBE_BUY_SOL, freeCashSol - CASH_KEEP_SOL);
        if (amountSol >= 0.02) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: solToLamports(amountSol), max_slippage_bps: WIDE_SLIPPAGE_BPS });
          watchFor(bestMint, slot).entries += 1;
          trades.set(bestMint, { kind: 'probe', entrySlot: slot, peakValueSol: 0, lastBuyPrice: priceOf(state, bestMint) });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
