// Dip-Recovery / Confirmed-Strength Sniper.
//
// A pump.fun paper-trading bot for make.fun's pumpfun-replay/v2 harness
// (Node 22, `node /bot/main.ts`). It never chases the first tick of strength
// and never buys a pullback: it buys a coin only after the coin has *proved*
// its early strength and *held* it.
//
// Entry (one filled buy per coin, 0.03 SOL):
//   - A coin is watched from its CreateEvent (or first trade); its first-seen
//     price is the virtual-reserve ratio at that moment.
//   - It is ARMED when its price first reaches >= +25% over first-seen with
//     at least 5 trades.
//   - It is BOUGHT on a later batch, only while it still holds >= +20% over
//     first-seen (no deep fade since arming) and at most +100% (never chase a
//     parabolic runaway). A buy the market rejects, or whose transaction
//     fails, never opened a position, so the coin is released and may be
//     tried again on a later batch. Max 5 open positions; every buy respects
//     the 1% of real reserve size cap and available cash.
//
// Exit (whole position, whichever comes first):
//   - take-profit +25% over the entry fill price,
//   - trailing exit: sell when the price falls 10% below its peak since
//     entry, once that peak reached +15% over entry,
//   - stop-loss -12% under the entry fill price,
//   - slot-age exit after 7200 slots, so capital turns over toward the
//     20-distinct-mints bar.
//
// Deliberately different from the surge-pullback entry (which buys a +60%
// surge AFTER a >=12% pullback) and from the early-strength momentum entry
// (which buys the first +10% with 3 trades and rides to +50%): this one
// buys confirmed strength that holds, with quick exits.
//
// Deterministic: every decision is a pure function of replay state (slots,
// reserves, fills). No randomness, no clock, no network, no environment
// reads. All price comparisons are exact bigint cross-multiplications of
// virtual-reserve ratios, never floats. The house runs each entry twice and
// the two action logs must match.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

/** SOL spent per buy (0.03 SOL). */
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 3n) / 100n;
/** Smallest buy worth sending (0.01 SOL, the round-trip bar). */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** Arm when price >= first-seen * TRIGGER_NUM / TRIGGER_DEN (+25%). */
const TRIGGER_NUM = 5n;
const TRIGGER_DEN = 4n;
/** Buy only while price still >= first-seen * HOLD_NUM / HOLD_DEN (+20%). */
const HOLD_NUM = 6n;
const HOLD_DEN = 5n;
/** Never chase a coin already above first-seen * CHASE_NUM / CHASE_DEN (+100%). */
const CHASE_NUM = 2n;
const CHASE_DEN = 1n;
/** Minimum trades seen before arming. */
const MIN_TRADES = 5;
/** Take-profit: sell at entry * TP_NUM / TP_DEN (+25%). */
const TP_NUM = 5n;
const TP_DEN = 4n;
/** Trailing arm: peak >= entry * ARM_NUM / ARM_DEN (+15%). */
const ARM_NUM = 23n;
const ARM_DEN = 20n;
/** Trailing exit: sell at peak * GIVEBACK_NUM / GIVEBACK_DEN (10% below peak). */
const GIVEBACK_NUM = 9n;
const GIVEBACK_DEN = 10n;
/** Stop-loss: sell at entry * SL_NUM / SL_DEN (-12%). */
const SL_NUM = 22n;
const SL_DEN = 25n;
/** Slot-age exit: sell once the position is AGE_SLOTS slots old. */
const AGE_SLOTS = 7200;
/** Slippage allowance on every order (2000 bps = 20%). */
const MAX_SLIPPAGE_BPS = 2000;

// ------------------------------------------------------- exact price helpers

/** A price as a virtual-reserve ratio: q lamports of quote per t tokens. */
interface Price {
  q: bigint;
  t: bigint;
}

/** price a >= price b * num / den, exact bigint cross-multiplication. */
function gteScaled(a: Price, b: Price, num: bigint, den: bigint): boolean {
  return a.q * b.t * den >= a.t * b.q * num;
}

/** price a <= price b * num / den, exact bigint cross-multiplication. */
function lteScaled(a: Price, b: Price, num: bigint, den: bigint): boolean {
  return a.q * b.t * den <= a.t * b.q * num;
}

/** price a > price b, exact bigint cross-multiplication. */
function gtPrice(a: Price, b: Price): boolean {
  return a.q * b.t > a.t * b.q;
}

// ------------------------------------------------------------------- per-coin

interface Watched {
  /** Price at first sight (CreateEvent or first trade). */
  first: Price;
  /** Slot the coin first showed >= +25% with enough trades; null until armed. */
  armedSlot: number | null;
}

interface Held {
  /** Entry fill price (SOL per token, from the exact buy fill). */
  entry: Price;
  /** Slot the buy filled at. */
  entrySlot: number;
  /** Highest price seen since entry. */
  peak: Price;
}

const watched = new Map<string, Watched>();
/** Mints a buy order was sent for: one buy per coin, decided once. */
const decided = new Set<string>();
const held = new Map<string, Held>();

function curvePrice(state: BotState, mint: string): Price | null {
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  return { q: c.virtual_quote_reserves, t: c.virtual_token_reserves };
}

await runBot({
  onBatch(state, batch: Batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: (BuyInput | SellInput)[] = [];

    // --- fold this batch's fills into our tracking -------------------------
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        if (f.side === 'buy') {
          const tokens = BigInt(f.token_amount);
          const quote = BigInt(f.quote_lamports);
          if (tokens > 0n && quote > 0n) {
            const entry: Price = { q: quote, t: tokens };
            held.set(f.mint, { entry, entrySlot: f.slot, peak: entry });
          }
        } else {
          held.delete(f.mint);
        }
      } else if (f.side === 'buy') {
        // A buy that never filled (rejected by the market, or its tx failed)
        // never opened a position: release the coin so a later batch may try
        // again. One *filled* buy per coin still holds.
        decided.delete(f.mint);
      }
    }
    // Drop tracking for positions the harness closed (complete / flatten /
    // writeoff): the account no longer lists them and no sell is pending.
    for (const mint of [...held.keys()]) {
      if (state.positions.has(mint)) continue;
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      }
      if (!sellPending) held.delete(mint);
    }

    // --- exits first: sell whole positions on TP / trail / SL / age --------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount <= 0n) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let sellPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      }
      if (sellPending) continue;
      const price = curvePrice(state, mint);
      if (price === null) continue;
      // Update the peak since entry on every batch the coin is seen.
      if (gtPrice(price, h.peak)) h.peak = price;
      const takeProfit = gteScaled(price, h.entry, TP_NUM, TP_DEN);
      const stopLoss = lteScaled(price, h.entry, SL_NUM, SL_DEN);
      const trailing =
        gteScaled(h.peak, h.entry, ARM_NUM, ARM_DEN) &&
        lteScaled(price, h.peak, GIVEBACK_NUM, GIVEBACK_DEN);
      const aged = batch.slot - h.entrySlot >= AGE_SLOTS;
      if (takeProfit || stopLoss || trailing || aged) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // --- entries: arm on strength, buy only confirmed strength that holds --
    let free = state.freeCashLamports();
    // Sells in this reply do not free a slot until filled; buys are bounded
    // by the positions + pending buys already committed.
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const mint = e.mint;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (decided.has(mint) || held.has(mint)) continue;
      let w = watched.get(mint);
      if (w === undefined) {
        w = {
          first: {
            q: curve.virtual_quote_reserves,
            t: curve.virtual_token_reserves,
          },
          armedSlot: null,
        };
        watched.set(mint, w);
        continue;
      }
      if (curve.trades < MIN_TRADES) continue;
      const price = curvePrice(state, mint);
      if (price === null) continue;
      if (w.armedSlot === null) {
        if (gteScaled(price, w.first, TRIGGER_NUM, TRIGGER_DEN)) {
          w.armedSlot = batch.slot;
        }
        continue;
      }
      // Armed on an earlier batch: buy only while the strength holds (no
      // deep fade) and the coin has not run away past the chase cap.
      if (w.armedSlot >= batch.slot) continue;
      if (!gteScaled(price, w.first, HOLD_NUM, HOLD_DEN)) continue;
      if (gtPrice(price, { q: w.first.q * CHASE_NUM, t: w.first.t * CHASE_DEN })) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (slots <= 0 || free < amount + tx) continue;
      decided.add(mint);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
