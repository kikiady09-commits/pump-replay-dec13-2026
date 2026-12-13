// Harbor Lantern — a deterministic pump.fun paper-replay bot.
//
// Idea: most launches die within minutes, so we never buy a create. We wait
// until a very young curve (real reserve still small, so the price multiple
// from launch is modest) shows *broad, real* demand — several distinct
// buyers pushing the real SOL reserve up over a short slot window, sells
// still a minority of flow, and the creator not selling into it. Entry at
// large reserves lost money in testing: the crowd's move is already over.
// The harness caps one order at 1% of real reserve, which starves size on
// exactly the early coins worth buying, so we build the position with up
// to four quick follow-up orders at near-entry prices (never chasing a
// vertical move, never averaging into a loser). Exits are mechanical: a
// hard stop, a trailing stop
// once a position has run, and short slot time-stops so the five position
// slots recycle into fresh launches instead of rotting in dead curves.
// One shot per coin: no re-entry churn.
//
// Everything is a pure function of the batches seen: no clock, no random,
// no environment. Slot counts are the only clock (a slot is ~0.4s, so the
// 6-hour final window is roughly 54,000 slots).
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry window -------------------------------------------------------
const MIN_AGE_SLOTS = 8; // let the first prints land before judging demand
const MAX_AGE_SLOTS = 900; // ~6 min: the launch window, before the crowd peaks
const MIN_REAL_SOL = 1; // some committed SOL, but still early
const MAX_REAL_SOL = 8; // past this the easy multiple is already gone
const FLOW_WINDOW = 60; // slots of trade flow we judge (~24s)
const MIN_UNIQUE_BUYERS = 6;
const MIN_BUY_COUNT = 7;
const MIN_BUY_VOLUME_SOL = 1.5;
const MIN_NET_FLOW_SOL = 1.0;
const MAX_SELL_SHARE = 0.35; // sell volume / buy volume in the window
const MAX_SINGLE_BUY_SHARE = 0.5; // one whale is not broad demand
const MIN_RESERVE_GROWTH_SOL = 0.9; // real reserve growth across the window
const PEAK_TOLERANCE = 0.92; // real reserve still near its high (not dumped)

// ---- sizing -------------------------------------------------------------
// First order at the harness cap (1% of real reserve), then up to two
// build-up orders a few slots apart while the mark is near entry, to a
// total cost cap. This is position *construction*, not averaging into a
// move: a loser (ratio < 0.95) or a vertical pump (ratio > 1.6) gets no add.
const TARGET_STRONG_SOL = 0.5;
const TARGET_BASE_SOL = 0.35;
const STRONG_SCORE = 9;
const MAX_ADDS = 4;
const ADD_INTERVAL_SLOTS = 3;
const ADD_MIN_RATIO = 0.95;
const ADD_MAX_RATIO = 1.6;
const ADD_CAP_COST_SOL = 0.5; // beyond ~this, our own exit impact eats the edge
const PROBE_ADD_CAP_SOL = 0.1; // relaxed-pacing probes stay small
const MIN_ORDER_SOL = 0.012; // above the 0.01 SOL round-trip guardrail floor
const CASH_RESERVE_SOL = 0.4;

// ---- exits --------------------------------------------------------------
const STOP_RATIO = 0.84; // versus cost (fees included in cost)
const TRAIL_ARM_RATIO = 1.45;
const TRAIL_GIVEBACK = 0.65; // exit at 65% of the peak value ratio once armed
const FLOW_EXIT_SELL_MULT = 1.5; // recent sells overwhelm buys …
const FLOW_EXIT_MAX_RATIO = 1.1; // … while we are barely green
const SOFT_TIME_STOP_SLOTS = 900; // ~6 min: leave if not working
const SOFT_TIME_STOP_MAX_RATIO = 1.02;
const HARD_TIME_STOP_SLOTS = 6_000; // ~40 min: leave regardless
const STALE_SLOTS = 600; // no trades at all and not green: leave
// Tight buy slippage: with 2-slot latency, fills that already ran far past
// the decision price are chasing; rejecting them keeps entry near signal.
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 900;
const STOP_SLIPPAGE_BPS = 1_800; // wide: a stop must actually fill

// ---- guardrail pacing ---------------------------------------------------
// The final window is ~54k slots and needs round trips on >= 20 coins; the
// strict signal alone fires only ~17 times per 6 hours at dev rates. If we
// are deep into a window and still short, relax entry to small probes so
// the guardrail is met with margin, without diluting the strict book early.
const PACE_START_SLOTS = 30_000;
const PACE_TARGET_COINS = 30;

interface TradePrint {
  slot: number;
  buy: boolean;
  user: string;
  sol: number;
}

interface MintStats {
  createdSlot: number;
  creator: string;
  prints: TradePrint[];
  reserveTrail: { slot: number; real: number }[];
  peakReal: number;
  lastTradeSlot: number;
  attempts: number;
  lastAttemptSlot: number;
}

interface PositionMeta {
  firstSlot: number;
  peakRatio: number;
  adds: number;
  lastBuySlot: number;
  lockedIn: boolean;
  targetSol: number;
}

export interface HarborLantern {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createBot(): HarborLantern {
  const stats = new Map<string, MintStats>();
  const meta = new Map<string, PositionMeta>();
  const boughtCoins = new Set<string>(); // filled buys >= guardrail floor
  const finishedCoins = new Set<string>(); // one shot per coin
  let firstSlot = -1;

  function statsFor(mint: string, slot: number): MintStats {
    let s = stats.get(mint);
    if (!s) {
      s = {
        createdSlot: slot,
        creator: '',
        prints: [],
        reserveTrail: [],
        peakReal: 0,
        lastTradeSlot: slot,
        attempts: 0,
        lastAttemptSlot: -1_000_000,
      };
      stats.set(mint, s);
    }
    return s;
  }

  // Estimated SOL proceeds of selling `tokens` into the curve now, net of
  // the ~125 bps curve fees. Constant-product: proceeds = Vq*t/(Vt+t).
  function markValueSol(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (!curve || tokens <= 0n) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    const t = Number(tokens);
    if (vt <= 0 || vq <= 0 || t <= 0) return 0;
    return (vq * t) / (vt + t) * 0.9875;
  }

  interface Flow {
    uniqueBuyers: number;
    buyCount: number;
    buyVol: number;
    sellVol: number;
    maxBuy: number;
    reserveGrowth: number;
    creatorSold: boolean;
  }

  function flowOf(s: MintStats, slot: number): Flow {
    const from = slot - FLOW_WINDOW;
    const buyers = new Set<string>();
    let buyCount = 0;
    let buyVol = 0;
    let sellVol = 0;
    let maxBuy = 0;
    let creatorSold = false;
    for (const p of s.prints) {
      if (p.slot < from) continue;
      if (p.buy) {
        buyers.add(p.user);
        buyCount++;
        buyVol += p.sol;
        if (p.sol > maxBuy) maxBuy = p.sol;
      } else {
        sellVol += p.sol;
        if (s.creator !== '' && p.user === s.creator) creatorSold = true;
      }
    }
    let reserveGrowth = 0;
    for (const r of s.reserveTrail) {
      if (r.slot >= from) {
        reserveGrowth = s.reserveTrail[s.reserveTrail.length - 1].real - r.real;
        break;
      }
    }
    return {
      uniqueBuyers: buyers.size,
      buyCount,
      buyVol,
      sellVol,
      maxBuy,
      reserveGrowth,
      creatorSold,
    };
  }

  // Score a candidate; -1 means "not a Harbor Lantern entry".
  function entryScore(
    state: BotState,
    mint: string,
    slot: number,
    relaxed: boolean,
  ): number {
    const curve = state.curves.get(mint);
    const s = stats.get(mint);
    if (!curve || !s || curve.complete) return -1;
    const age = slot - s.createdSlot;
    if (age < MIN_AGE_SLOTS || age > (relaxed ? 4_500 : MAX_AGE_SLOTS)) return -1;
    const real = Number(curve.real_quote_reserves) / LAMPORTS;
    if (real < (relaxed ? 0.7 : MIN_REAL_SOL) || real > (relaxed ? 25 : MAX_REAL_SOL)) {
      return -1;
    }
    if (real < s.peakReal * PEAK_TOLERANCE) return -1;
    const f = flowOf(s, slot);
    const minBuyers = relaxed ? 3 : MIN_UNIQUE_BUYERS;
    const minBuyVol = relaxed ? 0.6 : MIN_BUY_VOLUME_SOL;
    const minNet = relaxed ? 0.3 : MIN_NET_FLOW_SOL;
    if (f.uniqueBuyers < minBuyers) return -1;
    if (f.buyCount < (relaxed ? 4 : MIN_BUY_COUNT)) return -1;
    if (f.buyVol < minBuyVol) return -1;
    if (f.buyVol - f.sellVol < minNet) return -1;
    if (f.sellVol > f.buyVol * MAX_SELL_SHARE) return -1;
    if (f.maxBuy > f.buyVol * MAX_SINGLE_BUY_SHARE) return -1;
    if (f.creatorSold) return -1; // creator dumping into demand: skip
    if (f.reserveGrowth < (relaxed ? 0.35 : MIN_RESERVE_GROWTH_SOL)) return -1;
    // Score: breadth and net flow dominate; reserve size matters because
    // the order cap (and therefore deployable size) scales with it.
    return (
      f.uniqueBuyers * 0.6 +
      Math.min(f.buyVol - f.sellVol, 6) * 0.8 +
      Math.min(f.reserveGrowth, 5) * 0.5 +
      Math.min(real, 40) * 0.12
    );
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- ingest events into our own stats -------------------------------
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const s = statsFor(e.mint, e.slot);
        s.createdSlot = e.slot;
        s.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const s = statsFor(e.mint, e.slot);
        s.prints.push({
          slot: e.slot,
          buy: e.is_buy,
          user: e.user,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        });
        const real = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        s.reserveTrail.push({ slot: e.slot, real });
        if (real > s.peakReal) s.peakReal = real;
        s.lastTradeSlot = e.slot;
        touched.add(e.mint);
        // Prune old prints/trail so memory stays bounded on long windows.
        const cutoff = slot - FLOW_WINDOW - 60;
        while (s.prints.length > 0 && s.prints[0].slot < cutoff) s.prints.shift();
        while (s.reserveTrail.length > 2 && s.reserveTrail[0].slot < cutoff) {
          s.reserveTrail.shift();
        }
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        if (BigInt(f.quote_lamports) >= 10_000_000n) boughtCoins.add(f.mint);
        const m = meta.get(f.mint);
        if (m) m.lastBuySlot = slot;
      }
      if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
        finishedCoins.add(f.mint);
        meta.delete(f.mint);
      }
    }

    const elapsed = slot - firstSlot;
    const relaxed = elapsed > PACE_START_SLOTS && boughtCoins.size < PACE_TARGET_COINS;

    // ---- exits first: free the slot before considering entries ----------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      let m = meta.get(mint);
      if (!m) {
        m = {
          firstSlot: slot,
          peakRatio: 1,
          adds: 0,
          lastBuySlot: slot,
          lockedIn: false,
          targetSol: TARGET_BASE_SOL,
        };
        meta.set(mint, m);
      }
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      if (cost <= 0) continue;
      const value = markValueSol(state, mint, holding.token_amount);
      const ratio = value / cost;
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const held = slot - m.firstSlot;
      const s = stats.get(mint);
      const f = s ? flowOf(s, slot) : null;

      let sellFraction = 0;
      let slippage = SELL_SLIPPAGE_BPS;
      if (ratio <= STOP_RATIO) {
        sellFraction = 1;
        slippage = STOP_SLIPPAGE_BPS;
      } else if (m.peakRatio >= TRAIL_ARM_RATIO && ratio <= m.peakRatio * TRAIL_GIVEBACK) {
        sellFraction = 1;
      } else if (
        f && f.sellVol > Math.max(f.buyVol * FLOW_EXIT_SELL_MULT, 0.5) &&
        ratio <= FLOW_EXIT_MAX_RATIO
      ) {
        sellFraction = 1;
        slippage = STOP_SLIPPAGE_BPS;
      } else if (held >= HARD_TIME_STOP_SLOTS) {
        sellFraction = 1;
      } else if (held >= SOFT_TIME_STOP_SLOTS && ratio <= SOFT_TIME_STOP_MAX_RATIO) {
        sellFraction = 1;
      } else if (
        s && slot - s.lastTradeSlot >= STALE_SLOTS && ratio <= 1.05 && held >= STALE_SLOTS
      ) {
        sellFraction = 1;
      }
      if (sellFraction > 0) {
        const tokens = sellFraction >= 1
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: slippage,
          });
          pendingMints.add(mint);
          if (sellFraction >= 1) finishedCoins.add(mint);
        }
      }
    }

    // Build-up adds: finish constructing the position at near-entry prices.
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    const txFee = Number(state.txFeeLamports()) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint) || finishedCoins.has(mint)) continue;
      const m = meta.get(mint);
      if (!m || m.adds >= MAX_ADDS) continue;
      if (slot - m.lastBuySlot < ADD_INTERVAL_SLOTS) continue;
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const addCap = m.targetSol <= 0.05 ? PROBE_ADD_CAP_SOL : ADD_CAP_COST_SOL;
      if (cost >= addCap) continue;
      const value = markValueSol(state, mint, holding.token_amount);
      const ratio = cost > 0 ? value / cost : 0;
      if (ratio < ADD_MIN_RATIO || ratio > ADD_MAX_RATIO) continue;
      const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const size = Math.min(cap * 0.98, addCap - cost, freeCash - CASH_RESERVE_SOL);
      if (size < MIN_ORDER_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingMints.add(mint);
      m.adds++;
      m.lastBuySlot = slot;
      freeCash -= size + txFee;
    }

    // ---- new entries, best score first, deterministic tie-break ---------
    const committed = state.committedPositionCount();
    const slotsFree = state.hello.caps.max_open_positions - committed -
      orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
    if (slotsFree > 0 && orders.length < maxOrders) {
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (finishedCoins.has(mint) || boughtCoins.has(mint)) continue;
        const s = stats.get(mint);
        if (!s || s.attempts >= 2) continue;
        if (slot - s.lastAttemptSlot < 60) continue;
        const score = entryScore(state, mint, slot, relaxed);
        if (score >= 0) candidates.push({ mint, score });
      }
      candidates.sort((a, b) =>
        b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0)
      );
      let opened = 0;
      for (const c of candidates) {
        if (opened >= slotsFree || orders.length >= maxOrders) break;
        const cap = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
        const target = relaxed
          ? 0.05
          : c.score >= STRONG_SCORE
          ? TARGET_STRONG_SOL
          : TARGET_BASE_SOL;
        const size = Math.min(target, cap * 0.98, freeCash - CASH_RESERVE_SOL);
        if (size < MIN_ORDER_SOL) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const s = stats.get(c.mint)!;
        s.attempts++;
        s.lastAttemptSlot = slot;
        meta.set(c.mint, {
          firstSlot: slot,
          peakRatio: 1,
          adds: 0,
          lastBuySlot: slot,
          lockedIn: false,
          targetSol: target,
        });
        pendingMints.add(c.mint);
        freeCash -= size + txFee;
        opened++;
      }
    }

    // Drop stats for long-dead mints we do not hold (bounded memory).
    if (slot % 2_000 === 0) {
      for (const [mint, s] of stats) {
        if (!state.positions.has(mint) && slot - s.createdSlot > 25_000) {
          stats.delete(mint);
        }
      }
    }
    return orders;
  }

  return { onBatch };
}
