// Launch sniper for the Pump.fun 6H Paper Sprint (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die within minutes. The only moment with a readable
// signal is the launch itself: a modest creator buy, no early dump, and at least
// one real outsider buying in. We take one small, capped shot per clean launch,
// cut losers fast (-4%), let winners run to +8% or an 8% trailing stop, and never
// hold longer than 8 slots. A cheap 0.01 SOL probe round trip on liquid curves
// keeps the entry above the 20-coin guardrail.
//
// Deterministic by construction: no clock, no environment, no unseeded
// randomness; iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface SniperParams {
  /** Slots after the CreateEvent inside which a snipe may be decided. */
  snipeWindow: number;
  /** Largest creator buy (SOL) a launch may show and still count as clean. */
  maxCreatorBuySol: number;
  /** Smallest single outsider buy (SOL) that confirms real interest. */
  minOutsiderBuySol: number;
  /** Distinct outsider buyers required before a snipe. */
  minBuyers: number;
  /** Real SOL bounds of the curve at decision time. */
  minRqSol: number;
  maxRqSol: number;
  /** Price now over the create price: allowed band. */
  minRunUp: number;
  maxRunUp: number;
  /** Net SOL over the last flowWindow slots must stay above this. */
  flowWindow: number;
  minFlowSol: number;
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exits. */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most sniper positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with a round trip of at least 0.01 SOL on
   * at least 20 coins. When the bot's own filled coins lag targetCoins scaled by
   * the share of paceSecs elapsed (block time since the first batch), it opens
   * tiny probe round trips (buy probeSol, sell it all as soon as the buy lands)
   * until it is back on pace.
   */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Smallest real SOL a curve needs for a probe buy. */
  probeMinRqSol: number;
  /** Net SOL over probeFlowWindow slots a probe curve needs. */
  probeFlowWindow: number;
  probeMinFlowSol: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

// The settings main.ts trades with: ultra-selective entries (3 distinct buyers,
// creator buy <= 0.2 SOL, run-up 1.05-1.4x in the first 5 slots), small stakes,
// fast exits, probes front-loaded so the 20-coin guardrail is covered early in
// the 6-hour final window. Chosen by sweeping variants on the dev window: this
// set lost the least (-0.13 SOL over the ~45h dev window, 68 round trips).
export const DEFAULT_PARAMS: SniperParams = {
  snipeWindow: 5,
  maxCreatorBuySol: 0.2,
  minOutsiderBuySol: 0.1,
  minBuyers: 3,
  minRqSol: 2,
  maxRqSol: 15,
  minRunUp: 1.05,
  maxRunUp: 1.4,
  flowWindow: 10,
  minFlowSol: 0,
  stakeSol: 0.05,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.08,
  stopLoss: 0.04,
  trail: 0.08,
  trailArm: 0.02,
  maxHold: 8,
  holdIfUp: 0.1,
  cooldown: 100,
  maxEntries: 1,
  maxMain: 4,
  targetCoins: 23,
  paceSecs: 7200,
  probeSol: 0.01,
  maxProbes: 1,
  probeMinRqSol: 8,
  probeFlowWindow: 30,
  probeMinFlowSol: 0.05,
  maxExposureSol: 5,
};

const LAMPORTS = 1e9;
/** Curve fee on a sell: protocol 95 bps + creator 30 bps fallback. */
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Launch {
  creator: string;
  createSlot: number;
  createPrice: number;
  creatorBuySol: number;
  creatorSold: boolean;
  outsiderSold: boolean;
  outsiderBuys: number;
  outsiderBuySol: number;
  biggestOutsiderBuy: number;
  buyers: Set<string>;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface HeldPos {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function flowOver(trades: TapeTrade[], now: number, w: number): number {
  let net = 0;
  for (let i = trades.length - 1; i >= 0; i--) {
    const tr = trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

export function createSniper(p: SniperParams = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, HeldPos>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Mints already probed once: a probe is a single round trip, never repeated. */
  const probed = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const launchOf = (mint: Pubkey): Launch => {
    let l = launches.get(mint);
    if (l === undefined) {
      l = {
        creator: '',
        createSlot: -1,
        createPrice: -1,
        creatorBuySol: 0,
        creatorSold: false,
        outsiderSold: false,
        outsiderBuys: 0,
        outsiderBuySol: 0,
        biggestOutsiderBuy: 0,
        buyers: new Set(),
        trades: [],
        entries: 0,
        lastExit: -1e12,
      };
      launches.set(mint, l);
    }
    return l;
  };

  /** A launch is clean enough for one small shot at slot `now`. */
  const cleanLaunch = (l: Launch, now: number, rqSol: number, priceNow: number): boolean => {
    if (l.createSlot < 0 || now - l.createSlot > p.snipeWindow) return false;
    if (l.creatorBuySol > p.maxCreatorBuySol) return false;
    if (l.creatorSold || l.outsiderSold) return false;
    if (l.outsiderBuys < 1 || l.biggestOutsiderBuy < p.minOutsiderBuySol) return false;
    if (l.buyers.size < p.minBuyers) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (l.createPrice <= 0) return false;
    const runUp = priceNow / l.createPrice;
    if (runUp < p.minRunUp || runUp > p.maxRunUp) return false;
    if (flowOver(l.trades, now, p.flowWindow) < p.minFlowSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const l = launchOf(e.mint);
          l.creator = e.creator;
          l.createSlot = e.slot;
          l.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const l = launchOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          l.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          traded.add(e.mint);
          if (e.user === l.creator) {
            if (e.is_buy) l.creatorBuySol += sol;
            else l.creatorSold = true;
          } else if (e.is_buy) {
            l.outsiderBuys++;
            l.outsiderBuySol += sol;
            if (sol > l.biggestOutsiderBuy) l.biggestOutsiderBuy = sol;
            l.buyers.add(e.user);
          } else {
            l.outsiderSold = true;
          }
        }
      }
      for (const mint of traded) {
        const l = launches.get(mint)!;
        let cut = 0;
        while (cut < l.trades.length && l.trades[cut]!.slot <= now - 40) cut++;
        if (cut > 0) l.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: take profit, stop loss, trailing stop, max hold, creator dump.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const l = launchOf(mint);
            if (h.filled) l.lastExit = now;
            else l.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const l = launchOf(mint);
        let exit = h.exiting;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && l.creatorSold) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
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

      // Then snipe entries: one small shot per clean launch.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const l = launches.get(mint)!;
        if (l.entries >= p.maxEntries || now - l.lastExit < p.cooldown) continue;
        const priceNow = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!cleanLaunch(l, now, rqSol, priceNow)) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
        l.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's filled coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || probed.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rqSol < p.probeMinRqSol) continue;
            const l = launches.get(mint);
            if (l === undefined || flowOver(l.trades, now, p.probeFlowWindow) < p.probeMinFlowSol) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            probed.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
