// Early-momentum paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). Written from scratch for the bounty
// "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win"
// (u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
//
// Thesis: most new pump.fun curves die flat, but the ones that run show it
// immediately — several distinct buyers, steady net SOL inflow, a modest
// run-up off the create price — and the 2-slot fill latency punishes anyone
// who buys the spike itself. So this bot buys young and small, before the
// move, and exits fast: take most of the profit early, let a stub ride with
// a near-breakeven stop, cut losers at a hard stop, and never chase a
// vertical. One buy per coin, no pyramiding, no shorts, no leverage.
//
// Deterministic by construction: a pure function of the batch stream — no
// clock, no environment, no randomness; iteration only over insertion-ordered
// maps fed by the harness. Price ratios use float64 math on integer
// reserves, which is deterministic for identical inputs.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry: max slots since CreateEvent. */
  maxAge: number;
  /** Entry: distinct non-creator buyers. */
  minBuyers: number;
  /** Entry: buy trades since create. */
  minBuys: number;
  /** Entry: net SOL inflow (buys minus sells) since create. */
  minNetSol: number;
  /** Entry: price now / create price must sit inside [runUpLo, runUpHi]. */
  runUpLo: number;
  runUpHi: number;
  /** Entry: real SOL reserve must sit inside [minRqSol, maxRqSol]. */
  minRqSol: number;
  maxRqSol: number;
  /** Entry: creator's own buys in the create slot, at most this many SOL. */
  maxCreatorBuySol: number;
  /** Entry: no single sell since create of at least this many SOL. */
  maxSingleSellSol: number;
  /** SOL per first (only) buy, before the 1%-of-real-reserve cap. */
  stakeSol: number;
  /** Slippage allowed on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** First take-profit: at +tp1, sell tp1Frac of the tokens. */
  tp1: number;
  tp1Frac: number;
  /** Full exit at +tpFull. */
  tpFull: number;
  /** Hard stop: sell all at this return (negative). */
  stopLoss: number;
  /** Trailing stop: sell all once the price falls this far below the best mark. */
  trailPct: number;
  /** Trailing stop arms once the mark reaches +trailArm. */
  trailArm: number;
  /** Max slots to hold, unless the mark is at least +holdIfUp. */
  maxHold: number;
  holdIfUp: number;
  /** Fade exit: net SOL over the last fadeWindow slots below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit at once on any single sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit at once when no trade has landed for this many slots. */
  noTradeSlots: number;
  /** Hold through the time limit and the trailing stop once real SOL passes this (completion is near). 0 = off. */
  rideRqSol: number;
  /** Guardrail pacing: after paceSecs of block time, if fewer than paceCoins distinct coins have been traded, loosen entry. */
  paceSecs: number;
  paceCoins: number;
  looseMinBuyers: number;
  looseMinNetSol: number;
  looseRunUpHi: number;
  looseMinRqSol: number;
}

/** The settings main.ts trades with. Chosen on the dev window with tools/sweep.ts, preferring flat regions over the single best cell. */
export const DEFAULT_PARAMS: Params = {
  maxAge: 60,
  minBuyers: 5,
  minBuys: 6,
  minNetSol: 1,
  runUpLo: 1.0,
  runUpHi: 1.42,
  minRqSol: 2,
  maxRqSol: 60,
  maxCreatorBuySol: 2.5,
  maxSingleSellSol: 1,
  stakeSol: 0.1,
  buySlipBps: 1000,
  tp1: 0.1,
  tp1Frac: 0.75,
  tpFull: 0.35,
  stopLoss: -0.15,
  trailPct: -0.12,
  trailArm: 0.15,
  maxHold: 150,
  holdIfUp: 0.2,
  fadeWindow: 30,
  fadeNetSol: 2,
  bigSellSol: 2,
  noTradeSlots: 300,
  rideRqSol: 0,
  paceSecs: 7200,
  paceCoins: 20,
  looseMinBuyers: 3,
  looseMinNetSol: 0.5,
  looseRunUpHi: 1.8,
  looseMinRqSol: 2,
};

const SOLf = (lamports: bigint): number => Number(lamports) / 1e9;

/** Per-mint tape, built from the batch stream. */
interface Tape {
  createdSlot: number;
  createPrice: number;
  creator: string;
  buyers: Set<string>;
  buyTrades: number;
  /** Net SOL inflow since create (buys minus sells). */
  netSol: number;
  creatorSold: boolean;
  creatorBuySol: number;
  /** Largest single sell, SOL, since create. */
  maxSellSol: number;
  lastTradeSlot: number;
  /** (slot, signed SOL) of every trade, for the fade window. */
  recent: { slot: number; sol: number }[];
  /** Entry decision taken (bought, or skipped for good). */
  decided: boolean;
  /** We have (or had) a position here. */
  entered: boolean;
  /** A sell of at least bigSellSol landed after our entry. */
  bigSellAfterEntry: boolean;
  complete: boolean;
}

/** Per-position runtime state, keyed by mint. */
interface Pos {
  entrySlot: number;
  /** Best mark (value / cost) seen so far. */
  bestR: number;
  /** First take-profit already taken. */
  tp1Done: boolean;
}

export interface Bot {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Build the bot for a parameter set. */
export function makeBot(p: Params): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, Pos>();
  const traded = new Set<Pubkey>();
  const pendingSell = new Set<Pubkey>();
  let firstBlockTime: number | null = null;

  const curvePrice = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const markRatio = (state: BotState, mint: Pubkey, tokens: bigint, cost: bigint): number => {
    const price = curvePrice(state, mint);
    if (price === 0 || cost === 0n) return 0;
    return (Number(tokens) * price) / Number(cost);
  };

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // --- fold the batch into the tapes -------------------------------------
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        tapes.set(e.mint, {
          createdSlot: e.slot,
          createPrice: price,
          creator: e.creator,
          buyers: new Set(),
          buyTrades: 0,
          netSol: 0,
          creatorSold: false,
          creatorBuySol: 0,
          maxSellSol: 0,
          lastTradeSlot: e.slot,
          recent: [],
          decided: false,
          entered: false,
          bigSellAfterEntry: false,
          complete: false,
        });
        continue;
      }
      if (e.event === 'CompleteEvent') {
        const t = tapes.get(e.mint);
        if (t !== undefined) t.complete = true;
        positions.delete(e.mint);
        continue;
      }
      // TradeEvent
      let t = tapes.get(e.mint);
      if (t === undefined) {
        // First sight through a trade (should not happen for universe mints, but stay safe).
        t = {
          createdSlot: e.slot,
          createPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          creator: e.creator,
          buyers: new Set(),
          buyTrades: 0,
          netSol: 0,
          creatorSold: false,
          creatorBuySol: 0,
          maxSellSol: 0,
          lastTradeSlot: e.slot,
          recent: [],
          decided: false,
          entered: false,
          bigSellAfterEntry: false,
          complete: false,
        };
        tapes.set(e.mint, t);
      }
      const sol = SOLf(BigInt(e.sol_amount));
      const signed = e.is_buy ? sol : -sol;
      t.netSol += signed;
      t.lastTradeSlot = e.slot;
      t.recent.push({ slot: e.slot, sol: signed });
      if (e.is_buy) {
        t.buyTrades += 1;
        if (e.user !== t.creator) t.buyers.add(e.user);
        else if (e.slot === t.createdSlot) t.creatorBuySol += sol;
      } else {
        if (sol > t.maxSellSol) t.maxSellSol = sol;
        if (e.user === t.creator) t.creatorSold = true;
        if (t.entered && sol >= p.bigSellSol) t.bigSellAfterEntry = true;
      }
    }

    // --- fills: track traded coins, clear pending sells --------------------
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') traded.add(f.mint);
      if (f.side === 'sell') pendingSell.delete(f.mint);
    }
    if (firstBlockTime === null) {
      const bt = batch.events.length > 0 ? batch.events[0].block_time : null;
      if (bt !== null && bt !== undefined) firstBlockTime = bt;
    }

    // --- pacing: loosen entry if the 20-coin guardrail is at risk ---------
    let minBuyers = p.minBuyers;
    let minNetSol = p.minNetSol;
    let runUpHi = p.runUpHi;
    let minRqSol = p.minRqSol;
    if (firstBlockTime !== null && batch.events.length > 0) {
      const bt = batch.events[0].block_time;
      if (bt !== null && bt !== undefined && bt - firstBlockTime >= p.paceSecs && traded.size < p.paceCoins) {
        minBuyers = p.looseMinBuyers;
        minNetSol = p.looseMinNetSol;
        runUpHi = p.looseRunUpHi;
        minRqSol = p.looseMinRqSol;
      }
    }

    // --- exits for open positions ------------------------------------------
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const t = tapes.get(mint);
      const pos = positions.get(mint) ?? { entrySlot: state.slot, bestR: 0, tp1Done: false };
      positions.set(mint, pos);
      const r = markRatio(state, mint, holding.token_amount, holding.cost_lamports);
      if (r > pos.bestR) pos.bestR = r;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rqSol = SOLf(curve.real_quote_reserves);
      const riding = p.rideRqSol > 0 && rqSol >= p.rideRqSol;

      // Recent net flow over the fade window.
      let fadeNet = 0;
      if (t !== undefined) {
        const cut = state.slot - p.fadeWindow;
        for (let i = t.recent.length - 1; i >= 0; i--) {
          if (t.recent[i].slot < cut) break;
          fadeNet += t.recent[i].sol;
        }
      }
      const noTrade = t === undefined ? false : state.slot - t.lastTradeSlot >= p.noTradeSlots;
      const stop = pos.tp1Done ? Math.max(p.stopLoss, -0.05) : p.stopLoss;

      let sellAll = false;
      let sellFrac = 0;
      if (t !== undefined && t.creatorSold) sellAll = true;
      else if (t !== undefined && t.bigSellAfterEntry) sellAll = true;
      else if (r > 0 && r <= 1 + stop) sellAll = true;
      else if (r >= 1 + p.tpFull) sellAll = true;
      else if (!riding && pos.bestR >= 1 + p.trailArm && r <= pos.bestR * (1 + p.trailPct)) sellAll = true;
      else if (fadeNet < -p.fadeNetSol) sellAll = true;
      else if (noTrade) sellAll = true;
      else if (!riding && state.slot - pos.entrySlot >= p.maxHold && r < 1 + p.holdIfUp) sellAll = true;
      else if (!pos.tp1Done && r >= 1 + p.tp1) sellFrac = p.tp1Frac;

      if (sellAll || sellFrac > 0) {
        if (orders.length >= caps.max_orders_per_batch) continue;
        const tokens = sellAll ? holding.token_amount : (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens <= 0n) continue;
        // A sell needs its tx fee in cash.
        if (free < tx) continue;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
        free -= tx;
        if (sellFrac > 0) pos.tp1Done = true;
      }
    }
    // Drop runtime state for positions that are gone (sold, completed, flattened).
    for (const mint of positions.keys()) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }

    // --- entries ------------------------------------------------------------
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const mint = e.mint;
      const t = tapes.get(mint);
      if (t === undefined || t.decided || t.complete) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        t.decided = true;
        continue;
      }
      const age = state.slot - t.createdSlot;
      if (age > p.maxAge) {
        t.decided = true;
        continue;
      }
      const rqSol = SOLf(curve.real_quote_reserves);
      if (rqSol < minRqSol || rqSol > p.maxRqSol) continue;
      if (t.buyers.size < minBuyers) continue;
      if (t.buyTrades < p.minBuys) continue;
      if (t.netSol < minNetSol) continue;
      if (t.creatorSold) {
        t.decided = true;
        continue;
      }
      if (t.creatorBuySol > p.maxCreatorBuySol) {
        t.decided = true;
        continue;
      }
      if (t.maxSellSol >= p.maxSingleSellSol) {
        t.decided = true;
        continue;
      }
      const price = curvePrice(state, mint);
      if (price === 0 || t.createPrice === 0) continue;
      const runUp = price / t.createPrice;
      if (runUp < p.runUpLo || runUp > runUpHi) continue;

      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(p.stakeSol * 1e9));
      const amount = cap < want ? cap : want;
      if (amount < LAMPORTS_PER_SOL / 100n) continue; // under 0.01 SOL is not worth the fees
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
      t.decided = true;
      t.entered = true;
      free -= amount + tx;
      slots -= 1;
    }

    // --- prune old tapes (keeps memory bounded; insertion order) -----------
    if (tapes.size > 4000) {
      for (const [mint, t] of tapes) {
        if (tapes.size <= 4000) break;
        if (!state.positions.has(mint) && !t.entered && state.slot - t.lastTradeSlot > 1000) tapes.delete(mint);
      }
    }
    return orders;
  }

  return { onBatch };
}
