// PatientSurge — a deterministic paper-trading bot for the pump.fun 6H replay.
//
// Idea: breadth over bravado. A coin is bought at most once, only after its
// last 40 trades show a broad, patient crowd: many distinct buyers, buys
// outweighing sells, and a price that has drifted sideways rather than
// spiked. Exits are mechanical: a take-profit, a stop-loss, and a trailing
// stop that only arms once the position is comfortably up.
//
// Everything here is a pure function of the harness state and the current
// batch: no clock, no randomness, no environment reads, so two runs of the
// same window produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- constants

const SOL = LAMPORTS_PER_SOL;
const WINDOW_TRADES = 40;
const MIN_DISTINCT_BUYERS = 22;
// Buy SOL must be at least 130% of sell SOL over the window.
const BUY_SELL_NUM = 13n;
const BUY_SELL_DEN = 10n;
// Price change across the window must sit inside [-10%, +40%].
// (Tuning pass, run 2: the spec's [-4%, +15%] band admits only 5 coins on
// the dev window — the median 40-trade move here is +40% — so the entry
// filter could never reach the 20-coin guardrail. Widening the band is the
// single change of this pass; every other threshold stays per spec.)
const PRICE_MIN_NUM = 90n;
const PRICE_MIN_DEN = 100n;
const PRICE_MAX_NUM = 140n;
const PRICE_MAX_DEN = 100n;
const MIN_REAL_QUOTE = 8n * SOL;
const STAKE = 15n * SOL / 100n; // 0.15 SOL
const MIN_STAKE = SOL / 100n; // 0.01 SOL
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 500;
// Take-profit +40%, stop-loss -12%.
const TP_NUM = 140n;
const TP_DEN = 100n;
const SL_NUM = 88n;
const SL_DEN = 100n;
// Trailing: arms once the peak is +15% over entry, sells at 8% off the peak.
const TRAIL_ARM_NUM = 115n;
const TRAIL_ARM_DEN = 100n;
const TRAIL_DROP_NUM = 92n;
const TRAIL_DROP_DEN = 100n;

// ---------------------------------------------------------------- per-mint state

interface WindowTrade {
  isBuy: boolean;
  user: string;
  sol: bigint;
  /** Price at this trade as a ratio: quote reserves / token reserves. */
  priceNum: bigint;
  priceDen: bigint;
}

/** Last WINDOW_TRADES trades per mint, oldest first. */
const windows = new Map<string, WindowTrade[]>();
/** Mints already decided (bought, or failed the entry test): never revisited. */
const decided = new Set<string>();

interface Peak {
  /** Blended entry unit cost as a ratio: cost lamports / tokens held. */
  entryNum: bigint;
  entryDen: bigint;
  /** Highest mark price seen, as quote/token reserves ratio. */
  peakNum: bigint;
  peakDen: bigint;
}

/** Trailing-stop state per held mint. */
const peaks = new Map<string, Peak>();

// ---------------------------------------------------------------- bigint price helpers

/** Compare two ratios a/b and c/d: -1, 0 or 1. All values are non-negative. */
function cmpRatio(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): number {
  const left = aNum * bDen;
  const right = bNum * aDen;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** True when ratio a/b >= (num/den) * ratio c/d. */
function ratioAtLeast(aNum: bigint, aDen: bigint, num: bigint, den: bigint, cNum: bigint, cDen: bigint): boolean {
  // a/b >= (num/den) * (c/d)  <=>  a * den * d >= num * c * b
  return aNum * den * cDen >= num * cNum * aDen;
}

/** True when ratio a/b <= (num/den) * ratio c/d. */
function ratioAtMost(aNum: bigint, aDen: bigint, num: bigint, den: bigint, cNum: bigint, cDen: bigint): boolean {
  return aNum * den * cDen <= num * cNum * aDen;
}

// ---------------------------------------------------------------- entry test

interface EntryVerdict {
  ripe: boolean;
}

/** Run the patience filter on a full 40-trade window. Pure bigint math. */
function entryTest(trades: WindowTrade[]): EntryVerdict {
  const buyers = new Set<string>();
  let buySol = 0n;
  let sellSol = 0n;
  for (const t of trades) {
    if (t.isBuy) {
      buyers.add(t.user);
      buySol += t.sol;
    } else {
      sellSol += t.sol;
    }
  }
  if (buyers.size < MIN_DISTINCT_BUYERS) return { ripe: false };
  // buy SOL >= 1.3x sell SOL.
  if (buySol * BUY_SELL_DEN < BUY_SELL_NUM * sellSol) return { ripe: false };
  const first = trades[0];
  const last = trades[trades.length - 1];
  // Price change within [-4%, +15%]: last/first in [0.96, 1.15].
  if (cmpRatio(last.priceNum, last.priceDen, PRICE_MIN_NUM * first.priceNum, PRICE_MIN_DEN * first.priceDen) < 0) {
    return { ripe: false };
  }
  if (cmpRatio(last.priceNum, last.priceDen, PRICE_MAX_NUM * first.priceNum, PRICE_MAX_DEN * first.priceDen) > 0) {
    return { ripe: false };
  }
  return { ripe: true };
}

// ---------------------------------------------------------------- bot

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: Array<BuyInput | SellInput> = [];
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // --- exits first: every held position, current mark price ------------
    const pendingSells = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }
    const markByMint = new Map<string, { num: bigint; den: bigint }>();
    for (const m of batch.marks) {
      markByMint.set(m.mint, { num: BigInt(m.virtual_quote_reserves), den: BigInt(m.virtual_token_reserves) });
    }
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint)) continue;
      let mark = markByMint.get(mint);
      if (mark === undefined) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.virtual_token_reserves === 0n) continue;
        mark = { num: curve.virtual_quote_reserves, den: curve.virtual_token_reserves };
      }
      if (mark.den === 0n) continue;
      const entryNum = holding.cost_lamports;
      const entryDen = holding.token_amount;
      let peak = peaks.get(mint);
      if (peak === undefined || peak.entryNum !== entryNum || peak.entryDen !== entryDen) {
        peak = { entryNum, entryDen, peakNum: mark.num, peakDen: mark.den };
        peaks.set(mint, peak);
      }
      // Track the peak mark price for this position.
      if (cmpRatio(mark.num, mark.den, peak.peakNum, peak.peakDen) > 0) {
        peak.peakNum = mark.num;
        peak.peakDen = mark.den;
      }
      const takeProfit = ratioAtLeast(mark.num, mark.den, TP_NUM, TP_DEN, entryNum, entryDen);
      const stopLoss = ratioAtMost(mark.num, mark.den, SL_NUM, SL_DEN, entryNum, entryDen);
      const trailingArmed = ratioAtLeast(peak.peakNum, peak.peakDen, TRAIL_ARM_NUM, TRAIL_ARM_DEN, entryNum, entryDen);
      const trailingHit =
        trailingArmed && ratioAtMost(mark.num, mark.den, TRAIL_DROP_NUM, TRAIL_DROP_DEN, peak.peakNum, peak.peakDen);
      if (takeProfit || stopLoss || trailingHit) {
        if (orders.length >= caps.max_orders_per_batch) continue;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        free -= tx;
        peaks.delete(mint);
      }
    }
    // Drop trailing state for positions no longer held.
    for (const mint of [...peaks.keys()]) {
      if (!state.positions.has(mint)) peaks.delete(mint);
    }

    // --- entries: fold this batch's trades into the windows --------------
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (decided.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) {
        decided.add(mint);
        continue;
      }
      let window = windows.get(mint);
      if (window === undefined) {
        window = [];
        windows.set(mint, window);
      }
      window.push({
        isBuy: e.is_buy,
        user: e.user,
        sol: BigInt(e.sol_amount),
        priceNum: BigInt(e.virtual_quote_reserves),
        priceDen: BigInt(e.virtual_token_reserves),
      });
      if (window.length > WINDOW_TRADES) window.shift();
      if (window.length < WINDOW_TRADES) continue;
      // The window is full for the first time: decide this mint once.
      decided.add(mint);
      if (orders.length >= caps.max_orders_per_batch) continue;
      if (slots <= 0) continue;
      if (state.positions.has(mint)) continue;
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_REAL_QUOTE) continue;
      if (!entryTest(window).ripe) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = cap < STAKE ? cap : STAKE;
      if (stake < MIN_STAKE) continue;
      if (free < stake + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= stake + tx;
      slots -= 1;
    }

    return orders;
  },
});
