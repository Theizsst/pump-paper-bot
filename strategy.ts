// Disiplin: a capital-preservation bot for the pump.fun 6h replay.
//
// The design starts from what kills bots on bonding curves: trade fees of
// about 1.25% each way, a fee on every order sent (filled or not), two
// slots of latency, and a field of coins most of which go to zero. A bot
// that trades a lot, or sizes like it is sure, donates its stack to fees
// and dumps. So this bot trades rarely, small, and only into strength it
// can measure, and it treats the guardrails (round trips of at least
// 0.01 SOL on at least 20 coins, drawdown at most 50%, finish above zero)
// as the actual objective: qualify first, then let a few good trades pay.
//
// Three parts:
//  1. Main trades. A curve must be mature and liquid, with accelerating
//     net inflow from several distinct buyers and its price near the
//     window high. One buy of stakeSol, never averaged, never pyramided.
//     Exits are mechanical: hard stop, trailing stop once armed, a fade
//     exit when net flow turns, and a time limit.
//  2. Probe trips. Tiny round trips on the most liquid mature curves,
//     paced against the run's clock, so the 20-coin guardrail is met by
//     design instead of by luck.
//  3. A drawdown brake. Equity is marked every batch; past the first
//     brake line no new main trades open, past the second the bot closes
//     everything and sits out, so the 50% guardrail cannot be reached.
//
// Deterministic by construction: no clock, no randomness, no environment;
// every decision is a function of the batch stream alone.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Tape window for the entry signal, in slots. */
  window: number;
  /** Fade-exit lookback, in slots. */
  fadeWindow: number;
  /** Curve age before any trade, in slots. */
  minAge: number;
  /** Real quote reserves (SOL) a curve must sit inside to be traded. */
  minRqSol: number;
  maxRqSol: number;
  /** Entry signal: net inflow over the window (SOL). */
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  maxBuyerShare: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  /** One main position's size (SOL). No second buy is ever added. */
  stakeSol: number;
  maxMain: number;
  maxExposureSol: number;
  buySlipBps: number;
  /** Exit lines, as fractions of cost / peak value. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  fadeNetSol: number;
  maxHold: number;
  /** Probe trips: size, targets and pacing (seconds of block time). */
  probeSol: number;
  targetCoins: number;
  paceSecs: number;
  maxProbes: number;
  probeMinRqSol: number;
  probeMaxRqSol: number;
  /** Drawdown brake lines, as fractions below peak equity. */
  brakeSoft: number;
  brakeHard: number;
  /** Block-time seconds after which nothing new opens, then all closes. */
  stopEntriesSecs: number;
  flattenSecs: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 45,
  fadeWindow: 20,
  minAge: 500,
  minRqSol: 10,
  maxRqSol: 250,
  minNetSol: 1.0,
  minBuys: 4,
  minBuyers: 4,
  maxBuyerShare: 0.5,
  minPriceUp: 0.03,
  maxPriceUp: 0.45,
  nearHigh: 0.95,
  stakeSol: 0.08,
  maxMain: 3,
  maxExposureSol: 0.4,
  buySlipBps: 1500,
  stopLoss: 0.1,
  trailArm: 0.12,
  trail: 0.06,
  fadeNetSol: 0.6,
  maxHold: 900,
  probeSol: 0.02,
  targetCoins: 26,
  paceSecs: 19_800,
  maxProbes: 3,
  probeMinRqSol: 8,
  probeMaxRqSol: 400,
  brakeSoft: 0.1,
  brakeHard: 0.2,
  stopEntriesSecs: 19_200,
  flattenSecs: 20_700,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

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
  entered: boolean;
  probed: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe trips in flight: mint -> true once the sell has been sent. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins with a completed round trip of at least 0.01 SOL (own sells only). */
  const trippedCoins = new Set<Pubkey>();
  const tripBuys = new Map<Pubkey, number>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let peakEquity = 10;
  let satOut = false;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entered: false, probed: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** The entry signal: measured strength, several buyers, price near its high. */
  const signal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    // Density: the tape must be thick enough that marks (and so the stop
    // lines) track the price instead of discovering it after a gap.
    let inWindow = 0;
    for (const tr of t.trades) if (tr.slot > from) inWindow++;
    if (inWindow < 18) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || high <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return top <= p.maxBuyerShare * buySol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      // A filled own sell closes a trip: remember the coin and its buy size.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy') tripBuys.set(f.mint, (tripBuys.get(f.mint) ?? 0) + Number(f.quote_lamports ?? 0) / LAMPORTS);
        if (f.side === 'sell' && (tripBuys.get(f.mint) ?? 0) >= 0.01) trippedCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      const orders: OrderInput[] = [];
      const cap = Math.min(state.hello.caps.max_orders_per_batch, 6);
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;

      /** Close value of a position at the latest marks, fees taken out. */
      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        if (pos === undefined) return 0;
        const mk = marks.get(mint);
        const curve = state.curves.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve?.virtual_quote_reserves ?? 0n);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve?.virtual_token_reserves ?? 0n);
        const tokens = Number(pos.token_amount);
        if (vt <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Mark equity and work the drawdown brake before anything else.
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, closeValue(mint));
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      if (drawdown > p.brakeHard) satOut = true;
      const braked = drawdown > p.brakeSoft || satOut;

      const sellAll = (mint: Pubkey): void => {
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingByMint.has(mint)) return;
        if (orders.length >= cap) return;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      };

      // Exits first: brake, endgame flatten, then the mechanical lines.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value > h.peakValue) h.peakValue = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let exit = h.exiting;
        if (satOut || elapsed >= p.flattenSecs) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        sellAll(mint);
      }

      // Probes: sell the whole probe on the first batch after its buy landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        sellAll(mint);
        if (!selling) probes.set(mint, true);
      }
      if (satOut) return orders;

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      const buy = (mint: Pubkey, sol: number): boolean => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(sol, capSol);
        if (amount < 0.01 || amount + tx > free) return false;
        if (orders.length >= cap) return false;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        return true;
      };

      // Probe entries: front-loaded, so the trip count is banked early and
      // the rest of the run can be picky. Any mature, liquid curve the bot
      // has seen is a candidate; the deepest one wins.
      if (trippedCoins.size + probes.size < p.targetCoins && probes.size < p.maxProbes && elapsed < p.stopEntriesSecs) {
        let best: Pubkey | null = null;
        let bestRq = 0;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          const t = tapes.get(mint);
          if (t !== undefined && t.probed) continue;
          if (curve.created_slot === null || now - curve.created_slot < p.minAge) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < p.probeMinRqSol || rq > p.probeMaxRqSol || curve.trades < 12) continue;
          if (rq > bestRq) {
            bestRq = rq;
            best = mint;
          }
        }
        if (best !== null && buy(best, p.probeSol)) {
          tapeOf(best).probed = true;
          probes.set(best, false);
        }
      }

      // Main entries: rare, small, and only into measured strength.
      if (!braked && elapsed < p.stopEntriesSecs && held.size < p.maxMain) {
        let exposure = 0;
        for (const mint of held.keys()) exposure += Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        const slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
        if (slotsLeft > 0 && exposure + p.stakeSol <= p.maxExposureSol) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            const t = tapes.get(mint);
            if (t === undefined || t.entered) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            if (!signal(t, now, rq)) continue;
            if (buy(mint, p.stakeSol)) {
              t.entered = true;
              held.set(mint, { opened: now, peakValue: 0, exiting: false });
              break;
            }
          }
        }
      }
      return orders;
    },
  };
}
