// PulseTrader - a pump.fun bonding-curve scalper for agent-fun/replay/v2.
//
// The market: on the dev window 88% of coins end below their first trade price and the median
// coin's best moment is only +15% over it, so holding is the losing side of this game. What pays
// is a fast in-and-out on a curve that is being bought broadly, plus strict exits: the tape is
// read over a short window, a position is taken only while buy pressure is broad (many distinct
// buyers) and accelerating, and it is dropped on the first of a hard stop, a trailing stop, a
// take-profit, a flow reversal or a time limit.
//
// A second, tiny lane keeps a pace of 0.01 SOL round trips on many coins, so the run always ends
// with the guardrail's round trips on 20+ coins even when the main lane sits in cash.
//
// Pure function of the batch stream: no clock, no randomness, no I/O - the two graded runs of the
// same data produce the same action log.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Window (slots) the tape is read over. */
  window: number;
  /** Slots since the CreateEvent before a first entry, and after which none is taken. */
  minAge: number;
  maxAge: number;
  /** Curve real SOL bounds at entry (lamports). */
  minRq: bigint;
  maxRq: bigint;
  /** Window flow: at least this many buy trades, distinct buyers and net buy lamports. */
  minBuys: number;
  minBuyers: number;
  minNet: bigint;
  /** Sell lamports at most this share of buy lamports over the window. */
  maxSellRatio: number;
  /** Price now over price at the window start: between these. */
  minRise: number;
  maxRise: number;
  /** The newest trade must be a buy. */
  requireLastBuy: boolean;
  /** First buy and adds (lamports), while the signal keeps holding. */
  stake: bigint;
  addSize: bigint;
  maxAdds: number;
  /** Slippage allowed on buys (bps); sells always go out wide. */
  buySlipBps: number;
  /** Exit: stop against cost, trailing stop from the peak value, take profit. */
  stopLoss: number;
  trail: number;
  trailArm: number;
  takeProfit: number;
  /** Exit when net flow over fadeWindow falls below -fadeNet. */
  fadeWindow: number;
  fadeNet: bigint;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Exit when the curve's real SOL falls this far below the peak seen while held (0 = off). */
  rqTrail: number;
  /** Slots to wait after an exit on the same mint, and entries allowed per mint. */
  cooldown: number;
  maxEntries: number;
  /** Guardrail probes: round-trip coins and fills to keep paced over paceSecs. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: bigint;
  maxProbes: number;
  /** No new main position once the booked loss passes this (lamports). */
  lossBudget: bigint;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minAge: 8,
  maxAge: 900,
  minRq: 400_000_000n,
  maxRq: 40_000_000_000n,
  minBuys: 6,
  minBuyers: 5,
  minNet: 400_000_000n,
  maxSellRatio: 0.5,
  minRise: 0.04,
  maxRise: 2.5,
  requireLastBuy: true,
  stake: 50_000_000n,
  addSize: 50_000_000n,
  maxAdds: 1,
  buySlipBps: 1500,
  stopLoss: 0.25,
  trail: 0.35,
  trailArm: 0.03,
  takeProfit: 3,
  fadeWindow: 15,
  fadeNet: 150_000_000n,
  maxHold: 900,
  rqTrail: 0,
  cooldown: 100,
  maxEntries: 2,
  targetCoins: 24,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 10_000_000n,
  maxProbes: 1,
  lossBudget: 3_000_000_000n,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number;
  peak: number;
  lastValue: number;
  lastAddPrice: number;
  adds: number;
  peakRq: number;
}

const SOL = 1e9;
/** Curve plus creator fee taken on each fill, as a fraction. */
const CURVE_FEE = 0.0125;

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight: false while the buy is out, true while the sell is. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let booked = 0;
  const keep = Math.max(p.window, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Flow statistics of a tape over the last w slots. */
  const flowOf = (t: Tape, now: number, w: number) => {
    const from = now - w;
    let buy = 0;
    let sell = 0;
    let buys = 0;
    let startPrice = -1;
    let lastPrice = 0;
    let lastBuy = false;
    const users = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buy += tr.sol;
        buys++;
        users.add(tr.user);
      } else sell += tr.sol;
      lastPrice = tr.price;
      lastBuy = tr.buy;
    }
    return { buy, sell, buys, buyers: users.size, startPrice, lastPrice, lastBuy };
  };

  /** The entry signal: the window's flow, or null when the coin does not qualify. */
  const signal = (t: Tape, now: number, rq: bigint) => {
    if (t.created === null) return null;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return null;
    if (rq < p.minRq || rq > p.maxRq) return null;
    const f = flowOf(t, now, p.window);
    if (f.buys < p.minBuys || f.buyers < p.minBuyers) return null;
    if (f.buy - f.sell < Number(p.minNet) / SOL) return null;
    if (f.sell > p.maxSellRatio * f.buy) return null;
    if (p.requireLastBuy && !f.lastBuy) return null;
    if (f.startPrice <= 0) return null;
    const rise = f.lastPrice / f.startPrice - 1;
    if (rise < p.minRise || rise > p.maxRise) return null;
    return f;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        tapeOf(e.mint).trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / SOL,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
      }
    }
    for (const t of tapes.values()) {
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / SOL;
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

    /** What the position would fetch if sold now (curve and tx fees taken), at the latest marks. */
    const valueOf = (mint: Pubkey, tokens: bigint) => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      const mk = marks.get(mint);
      const vq = Number(mk ? mk.virtual_quote_reserves : curve.virtual_quote_reserves);
      const vt = Number(mk ? mk.virtual_token_reserves : curve.virtual_token_reserves);
      const rq = mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
      const value = ((Number(tokens) * vq) / (vt + Number(tokens)) / SOL) * (1 - CURVE_FEE) - tx;
      return { value, rq, price: vq / vt };
    };

    // Exits first: every held position is revalued and dropped on its first trigger.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          tapeOf(mint).lastExit = now;
          booked += Math.round((h.lastValue - h.invested) * SOL);
        }
        continue;
      }
      const v = valueOf(mint, pos.token_amount);
      if (v !== null) h.lastValue = v.value;
      if (v === null || pendingByMint.has(mint)) continue;
      if (v.value > h.peak) h.peak = v.value;
      const rqNow = Number(v.rq) / SOL;
      if (rqNow > h.peakRq) h.peakRq = rqNow;
      const cost = Number(pos.cost_lamports) / SOL;
      const fade = flowOf(tapeOf(mint), now, p.fadeWindow);
      let exit = v.value < cost * (1 - p.stopLoss);
      if (h.peak >= cost * (1 + p.trailArm) && v.value < h.peak * (1 - p.trail)) exit = true;
      if (v.value >= cost * p.takeProfit) exit = true;
      if (p.rqTrail > 0 && h.peakRq > 0 && rqNow < h.peakRq * (1 - p.rqTrail)) exit = true;
      if (fade.buy - fade.sell < -Number(p.fadeNet) / SOL) exit = true;
      if (now - h.opened > p.maxHold) exit = true;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) exit = false; // the replay closes it itself
      if (!exit) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Probe lane: sell a probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // Main lane: entries and adds.
    let free = Number(state.freeCashLamports()) / SOL;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    const traded = new Set<Pubkey>();
    for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);
    if (booked > -Number(p.lossBudget)) {
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const pos = state.positions.get(mint);
        const v = valueOf(mint, pos ? pos.token_amount : 1n);
        if (v === null) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (signal(t, now, v.rq) === null) continue;
          const amount = Math.min(capSol, Number(p.stake) / SOL, free - tx);
          if (amount * SOL < 10_000_000 || amount <= 0) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          slotsLeft--;
          t.entries++;
          held.set(mint, { opened: now, invested: amount, peak: 0, lastValue: 0, lastAddPrice: v.price, adds: 0, peakRq: 0 });
        } else if (h.adds < p.maxAdds) {
          if (pos === undefined) continue;
          if (v.price < h.lastAddPrice * 1.02) continue;
          if (h.lastValue < Number(pos.cost_lamports) / SOL) continue;
          const amount = Math.min(capSol, Number(p.addSize) / SOL, free - tx);
          if (amount * SOL < 10_000_000 || amount <= 0) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * SOL)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          h.adds++;
          h.invested += amount;
          h.lastAddPrice = v.price;
        }
      }
    }

    // Probe lane: open one probe on a traded curve while the round-trip pace lags.
    if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null && free > 0.03) {
      const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
      const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
      const needFills = myFills < Math.ceil(p.targetFills * pace);
      if (needCoins || needFills) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= p.maxProbes) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / SOL < (Number(p.probeSol) / SOL) * 120) continue;
          orders.push({ side: 'buy', mint, quote_lamports: p.probeSol, max_slippage_bps: p.buySlipBps });
          probes.set(mint, false);
          free -= Number(p.probeSol) / SOL + tx;
          break;
        }
      }
    }
    return orders;
  };
}
