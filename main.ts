// Pump.fun 6H Paper Sprint (Dec 17) — deterministic paper-trading bot.
//
// What the dev window taught (128k events, 1,222 coins): buying generic early
// momentum at size loses after fees and 2-slot fill latency — the median coin
// that has already pumped is on its way down, and bundled/insider coins that
// reach deep reserve in seconds through a few huge wallets gap to near zero
// in one sell, straight through any stop. Local grading of a first version
// that staked 0.3–0.5 SOL up front lost 1.4 SOL; the fix was structure, not
// a better entry signal:
//   * Refuse concentrated coins: if the largest net-long wallet holds over
//     22% of real reserve (or the top five over 50%), never enter.
//   * Tiered probe entries only: extreme breadth (280+ distinct buyers),
//     deep reserve (40–65 SOL, 100+ buyers, at least 200s old) and cheap
//     breadth (60+ buyers, 4–14 SOL reserve) start at 0.03–0.06 SOL; tiny
//     0.011 SOL pacing probes (30+ buyers, 2–10 SOL reserve) fire only when
//     the distinct-coin count is behind the pace the 20-coin guardrail
//     needs in a 6-hour final window.
//   * Confirmation pyramiding: a coin that rises >=12% on still-positive
//     flow earns its full tier size (0.18–0.7 SOL, added in cap-sized
//     chunks, each re-checked); losers stay probe-sized. That asymmetry —
//     small stop-outs, occasional large tail wins — is the whole edge.
// Exits are mechanical: a -10% stop before confirmation, near-breakeven
// after it, half off at +35%, a trailing give-back, creator-dump and
// flow-fade exits, and a time stop. Sell slippage is left wide open so an
// exit always fills. Never rebuys a coin, never averages down, at most the
// harness's 5 concurrent positions. Paper money only.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill even when the curve gaps down

type Tier = 'S' | 'A' | 'B' | 'P';

interface Tape {
  t: number;
  user: string;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  creator: string | null;
  createdAt: number | null; // event timestamp (s)
  buyers: Set<string>;
  sellers: Set<string>;
  netByWallet: Map<string, number>; // buy SOL - sell SOL, for concentration
  peakPrice: number;
  lastTradeAt: number;
  creatorSoldAt: number | null;
  tape: Tape[]; // last ~90s of trades
  tier: Tier | null; // tier we bought (or are buying) at
  targetSol: number;
  boughtSol: number; // filled + pending buy spend we have committed
  firstBuyAt: number | null;
  peakRatio: number; // best mark/cost seen while held
  halved: boolean;
  confirmed: boolean; // price confirmed after entry: pyramided to full size
  done: boolean; // exited / rejected for good: never rebuy
}

const coins = new Map<string, Coin>();
let nowSec = 0;
let firstSlot = -1;
const distinctBought = new Set<string>();

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: null, createdAt: null, buyers: new Set(), sellers: new Set(),
      netByWallet: new Map(),
      peakPrice: 0, lastTradeAt: 0, creatorSoldAt: null, tape: [], tier: null,
      targetSol: 0, boughtSol: 0, firstBuyAt: null, peakRatio: 0, halved: false, confirmed: false,
      done: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

/** Recent-window flow: distinct buyers, buy SOL, sell SOL over the last `secs`. */
function flow(c: Coin, secs: number): { buyers: number; buySol: number; sellSol: number } {
  const who = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const x = c.tape[i];
    if (nowSec - x.t > secs) break;
    if (x.buy) { who.add(x.user); buySol += x.sol; } else sellSol += x.sol;
  }
  return { buyers: who.size, buySol, sellSol };
}

/** Share of real reserve the largest net-long wallets could dump at once. */
function concentration(c: Coin, reserveSol: number): { top1: number; top5: number } {
  if (reserveSol <= 0) return { top1: 1, top5: 1 };
  const nets = [...c.netByWallet.values()].filter((v) => v > 0).sort((a, b) => b - a);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  return { top1: (nets[0] ?? 0) / reserveSol, top5: sum(nets.slice(0, 5)) / reserveSol };
}

function classify(c: Coin, reserveSol: number, vsPeak: number, ageSec: number): { tier: Tier; target: number } | null {
  const buyers = c.buyers.size;
  // Bundled/insider pumps reach deep reserve in seconds through a few huge
  // wallets, then one sell gaps the curve to near zero — a stop cannot help.
  // Refuse concentrated coins outright, whatever the breadth headline says.
  const conc = concentration(c, reserveSol);
  if (conc.top1 > 0.22 || conc.top5 > 0.5) return null;
  if (buyers >= 280 && reserveSol >= 20 && ageSec >= 90 && ageSec <= 1_200 && vsPeak >= 0.85) {
    return { tier: 'S', target: 0.06 };
  }
  if (reserveSol >= 40 && reserveSol <= 65 && buyers >= 100 && ageSec >= 200 && ageSec <= 900 && vsPeak >= 0.88) {
    return { tier: 'A', target: 0.06 };
  }
  if (
    buyers >= 60 && reserveSol >= 4 && reserveSol <= 14 && ageSec <= 180 &&
    vsPeak >= 0.8 && reserveSol / buyers <= 0.25
  ) {
    return { tier: 'B', target: 0.03 };
  }
  return null;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    // Fold this batch's events into our per-coin view (state already has curves).
    const touched = new Set<string>();
    for (const e of batch.events) {
      const t = Number(e.timestamp);
      if (t > nowSec) nowSec = t;
      const c = coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdAt = t;
      } else if (e.event === 'TradeEvent') {
        const curve = state.curves.get(e.mint);
        if (curve) {
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (p > c.peakPrice) c.peakPrice = p;
        }
        c.lastTradeAt = t;
        const amtSol = Number(BigInt(e.quote_amount)) / SOL;
        c.netByWallet.set(e.user, (c.netByWallet.get(e.user) ?? 0) + (e.is_buy ? amtSol : -amtSol));
        if (e.is_buy) c.buyers.add(e.user);
        else {
          c.sellers.add(e.user);
          if (c.creator !== null && e.user === c.creator && c.creatorSoldAt === null) {
            c.creatorSoldAt = t;
          }
        }
        c.tape.push({ t, user: e.user, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL });
        while (c.tape.length > 0 && t - c.tape[0].t > 120) c.tape.shift();
      } else {
        c.done = true; // CompleteEvent: harness closes the position itself
      }
    }
    // Fills: a filled buy starts the holding clock; a filled sell that empties
    // us retires the coin.
    for (const f of batch.fills) {
      const c = coin(f.mint);
      if (f.side === 'buy' && f.status === 'filled') {
        distinctBought.add(f.mint);
        if (c.firstBuyAt === null) c.firstBuyAt = nowSec;
      }
      if (f.side === 'buy' && f.status !== 'filled' && c.boughtSol > 0 && !state.positions.has(f.mint)) {
        c.done = true; // rejected/failed entry: do not chase it again
      }
    }
    for (const mint of distinctBought) {
      if (!state.positions.has(mint)) {
        const c = coin(mint);
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
        if (!pendingBuy && c.firstBuyAt !== null) c.done = true;
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- Exits first: they free slots and stop the bleeding. ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const c = coin(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const tokens = holding.token_amount;
      // What a full sell would net right now: constant-product gross, less
      // ~1.25% curve fees and the tx fee.
      const gross = (curve.virtual_quote_reserves * tokens) / (curve.virtual_token_reserves + tokens);
      const netValue = Number(gross) * 0.9875 - Number(tx);
      const cost = Number(holding.cost_lamports);
      const ratio = cost > 0 ? netValue / cost : 1;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const heldSec = c.firstBuyAt === null ? 0 : nowSec - c.firstBuyAt;
      const tier = c.tier ?? 'B';
      const f60 = flow(c, 60);
      // Confirmation pyramiding: the entry stake is a probe. Only a coin that
      // rises >=15% on still-positive flow earns the full tier size; losers
      // stay small, which is where the payoff asymmetry comes from.
      if (!c.confirmed && ratio >= (tier === 'P' ? 1.3 : 1.12) && heldSec <= 360 && f60.buySol > f60.sellSol) {
        c.confirmed = true;
        c.targetSol = tier === 'S' ? 0.7 : tier === 'A' ? 0.55 : tier === 'B' ? 0.18 : 0.12;
      }
      const stop = c.confirmed ? 0.96 : 0.9;
      const timeStop = c.confirmed ? 900 : tier === 'P' ? 90 : 180;
      const creatorDumped =
        c.creatorSoldAt !== null && c.firstBuyAt !== null && c.creatorSoldAt >= c.firstBuyAt;
      let sellAll = false;
      let reason = '';
      if (ratio <= stop) { sellAll = true; reason = 'stop'; }
      else if (ratio >= 2.2) { sellAll = true; reason = 'moon'; }
      else if (c.halved && c.peakRatio >= 1.35 && ratio <= c.peakRatio * 0.85) { sellAll = true; reason = 'trail'; }
      else if (creatorDumped && heldSec >= 20 && ratio < 1.05) { sellAll = true; reason = 'creator'; }
      else if (heldSec >= 45 && f60.sellSol > f60.buySol * 1.8 && f60.sellSol > 0.5 && ratio < 1.05) { sellAll = true; reason = 'fade'; }
      else if (heldSec >= timeStop && ratio < (c.confirmed ? 1.05 : 1.08)) { sellAll = true; reason = 'time'; }
      else if (heldSec >= 1_800) { sellAll = true; reason = 'maxhold'; }
      else if (nowSec - c.lastTradeAt >= 90 && ratio < 1.0 && heldSec >= 60) { sellAll = true; reason = 'stale'; }
      void reason;
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
        free -= tx;
        pendingMints.add(mint);
      } else if (!c.halved && c.confirmed && ratio >= 1.35 && tokens > 2n) {
        orders.push({ side: 'sell', mint, token_amount: tokens / 2n, max_slippage_bps: SELL_SLIPPAGE_BPS });
        c.halved = true;
        free -= tx;
        pendingMints.add(mint);
      }
    }

    // ---- Entries / adds, best tier first. ----
    // Pacing for the 20-coin guardrail over a 6h final (~54k slots): want
    // roughly 28 distinct coins by slot +43k, so probes only fire when behind.
    const elapsedSlots = batch.slot - firstSlot;
    const paceTarget = Math.min(24, 3 + elapsedSlots / 2_200);
    const behindPace = distinctBought.size + state.committedPositionCount() < paceTarget;

    interface Cand { c: Coin; tier: Tier; target: number; reserveSol: number; score: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      const c = coin(mint);
      if (c.done || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || c.createdAt === null) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const vsPeak = c.peakPrice > 0 ? p / c.peakPrice : 0;
      const ageSec = nowSec - c.createdAt;
      const held = state.positions.has(mint);
      if (held) {
        // Adds happen only after confirmation (see exits loop), while the
        // coin is still near its peak, flow is positive and no wallet can
        // dump it single-handedly. The per-batch cap (1% of reserve) means
        // reaching full size takes several batches — each is re-checked.
        if (!c.tier || !c.confirmed || c.boughtSol >= c.targetSol) continue;
        if (vsPeak < 0.82) continue;
        const conc = concentration(c, reserveSol);
        if (conc.top1 > 0.22 || conc.top5 > 0.5) continue;
        const f60 = flow(c, 60);
        if (f60.buySol <= f60.sellSol) continue;
        cands.push({ c, tier: c.tier, target: c.targetSol, reserveSol, score: 100 });
        continue;
      }
      if (c.tier !== null) continue; // already entered once
      const hit = classify(c, reserveSol, vsPeak, ageSec);
      const f60 = flow(c, 60);
      if (hit && f60.buySol > f60.sellSol) {
        const score = hit.tier === 'S' ? 90 : hit.tier === 'A' ? 80 : 60;
        cands.push({ c, tier: hit.tier, target: hit.target, reserveSol, score: score + Math.min(9, c.buyers.size / 40) });
      } else if (
        behindPace && c.buyers.size >= 30 && reserveSol >= 2 && reserveSol <= 10 &&
        ageSec <= 600 && vsPeak >= 0.7 && concentration(c, reserveSol).top1 <= 0.25
      ) {
        cands.push({ c, tier: 'P', target: 0.011, reserveSol, score: 10 + Math.min(9, c.buyers.size / 20) });
      }
    }
    cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

    let committed = state.committedPositionCount();
    for (const cand of cands) {
      if (orders.length >= maxOrders) break;
      const { c } = cand;
      const isNew = !state.positions.has(c.mint);
      if (isNew) {
        if (committed >= state.hello.caps.max_open_positions) continue;
        // Keep a slot in reserve for S/A unless this is one.
        if ((cand.tier === 'B' || cand.tier === 'P') && committed >= state.hello.caps.max_open_positions - 1) continue;
        if (cand.tier === 'P' && committed >= 3) continue;
      }
      const cap = state.maxBuyLamports(c.mint);
      const want = BigInt(Math.round((cand.target - c.boughtSol) * SOL));
      if (want <= 0n) continue;
      const amount = want < cap ? want : cap;
      // Skip dust chunks, except a probe whose whole target is small.
      if (amount < BigInt(Math.round(0.01 * SOL))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      if (isNew) committed += 1;
      c.tier = cand.tier;
      c.targetSol = cand.target;
      c.boughtSol += Number(amount) / SOL;
      if (c.firstBuyAt === null) c.firstBuyAt = nowSec;
      pendingMints.add(c.mint);
    }
    return orders;
  },
});
