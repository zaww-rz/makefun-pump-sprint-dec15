// DIP-PYRAMID DOOR-EXIT — Pump.fun 6H Paper Sprint (Dec 15), pumpfun-replay/v2.
//
// Tournament doctrine, written before the build (hypothesis H40):
// this sprint pays only the top 10 net-PnL bots that clear the guardrails
// (a >=0.01 SOL round trip on >=20 mints, max drawdown <=50%, net PnL > 0),
// on a forward 6-hour window that does not exist yet. A safe bot that ends
// near 0 SOL is never paid, and prior replay work showed active flow signals
// have no reliable mean edge after the ~2.5% round-trip friction
// (95+30 bps per side + 105,000 lamports per order). So this bot does not
// optimise expected PnL. It buys a right tail, with perfect execution:
//
//   Edge claimed: on a bonding curve, profit comes only from other buyers'
//   inflow after we enter. Entering while real reserves are still small
//   (2-40 SOL, so graduation still multiplies price) into a coin with
//   broad, persistent net inflow, then pyramiding the maximum the size cap
//   allows (1% of real reserve per batch) while that inflow continues,
//   concentrates stake exactly on the paths that can pay many SOL.
//   Falsifier: inflow stops or reverses -> the door exit fires at once.
//
//   Lane 1 (main, max 3 concurrent): dip-or-breakout entries scored by net
//   inflow, unique buyers and buy/sell balance over a rolling slot window;
//   pyramid winners on a cooldown up to a per-mint cap; exits are a hard
//   stop, a trailing door off the peak curve-exit value (never spot MTM),
//   a partial take-profit, an inflow-reversal exit and a time stop.
//   Lane 2 (qualification, rotating): minimum-size round trips on liquid
//   coins until 24 mints are qualified (guardrail needs 20), so the
//   guardrail is banked early and cheaply instead of hoped for at the end.
//
// Execution rules: deterministic (no clock, no randomness, no network),
// one reply per batch via the vendored shim, caps respected before sending,
// exits retried after a rejected/failed fill until they land, fees counted
// in every exit-value estimate, decisions use only past events (no
// look-ahead), and all buying stops well before the 6-hour window ends.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 900; // ~6 minutes of flow at ~0.4s slots
const MAIN_MIN_RESERVE = 3 * SOL; // below this the size cap is too small to matter
const MAIN_MAX_RESERVE = 25 * SOL; // above this graduation upside is too thin
const MAIN_MAX_POSITIONS = 3;
const MAIN_PER_MINT_CAP = 2.5 * SOL; // bold-ke-target, one corpse cannot eat the roll
const MAIN_TOTAL_CAP = 7.5 * SOL;
const ADD_COOLDOWN_SLOTS = 150; // pyramid in steps, not every batch
const QUAL_TARGET = 24;
const QUAL_STAKE = 12_000_000; // 0.012 SOL, just over the 0.01 guardrail
const QUAL_MIN_RESERVE = 1.2 * SOL;
const QUAL_HOLD_SLOTS = 90;
const FEE_RATE = 0.0125; // 95 + 30 bps, per side
const TX_FEE = 105_000; // base + priority, per order
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2500; // the door must open: fill certainty first
const STOP_BUYING_SEC = 5.4 * 3600;
const EXIT_ALL_SEC = 5.85 * 3600;

interface Flow {
  slot: number;
  signed: number; // +buy / -sell, lamports
  user: string;
  isBuy: boolean;
}

interface MintStats {
  flow: Flow[];
  head: number;
  buyers: Map<string, number>;
  peakReserve: number;
  peakPrice: number;
  lastTradeSlot: number;
  createdSlot: number | null;
}

interface Holding {
  lane: 'main' | 'qual';
  boughtLamports: number; // filled buys only
  committedLamports: number; // filled + in-flight buys (caps use this)
  adds: number;
  firstBuySlot: number;
  lastAddSlot: number;
  peakExitValue: number;
  tookProfit: boolean;
  wantExit: boolean;
  sellPending: boolean;
}

const stats = new Map<string, MintStats>();
const holdings = new Map<string, Holding>();
const qualified = new Set<string>();
const qualBought = new Map<string, number>(); // mint -> filled buy lamports
const sentBuys = new Map<string, { mint: string; amount: number }>();
let orderSeq = 0;
let firstTimestamp: number | null = null;
let elapsedSec = 0;
let peakEquity = 10 * SOL;

function statsFor(mint: string): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = {
      flow: [],
      head: 0,
      buyers: new Map(),
      peakReserve: 0,
      peakPrice: 0,
      lastTradeSlot: -1,
      createdSlot: null,
    };
    stats.set(mint, s);
  }
  return s;
}

function prune(s: MintStats, slot: number): void {
  while (s.head < s.flow.length && s.flow[s.head].slot < slot - WINDOW_SLOTS) {
    const f = s.flow[s.head];
    if (f.isBuy) {
      const n = (s.buyers.get(f.user) ?? 1) - 1;
      if (n <= 0) s.buyers.delete(f.user);
      else s.buyers.set(f.user, n);
    }
    s.head += 1;
  }
  if (s.head > 512 && s.head * 2 > s.flow.length) {
    s.flow = s.flow.slice(s.head);
    s.head = 0;
  }
}

interface FlowSummary {
  net: number;
  buyVol: number;
  sellVol: number;
  buys: number;
  uniqueBuyers: number;
}

function summarise(s: MintStats, slot: number): FlowSummary {
  prune(s, slot);
  let net = 0;
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  for (let i = s.head; i < s.flow.length; i += 1) {
    const f = s.flow[i];
    net += f.signed;
    if (f.isBuy) {
      buyVol += f.signed;
      buys += 1;
    } else {
      sellVol -= f.signed;
    }
  }
  return { net, buyVol, sellVol, buys, uniqueBuyers: s.buyers.size };
}

/** What selling `tokens` into the curve now would actually return, fees in. */
function exitValueLamports(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
): number {
  const x = Number(virtualQuote);
  const y = Number(virtualToken);
  const t = Number(tokens);
  if (x <= 0 || y <= 0 || t <= 0) return 0;
  const gross = (x * t) / (y + t);
  return Math.max(0, gross * (1 - FEE_RATE) - TX_FEE);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const tx = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;

    // ---- learn from this batch's events (past data only) ----
    const traded = new Set<string>();
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time > 0) {
        if (firstTimestamp === null) firstTimestamp = e.block_time;
        elapsedSec = Math.max(elapsedSec, e.block_time - firstTimestamp);
      }
      if (e.event === 'CreateEvent') {
        statsFor(e.mint).createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const s = statsFor(e.mint);
        const amount = Number(BigInt(e.sol_amount));
        s.flow.push({
          slot: e.slot,
          signed: e.is_buy ? amount : -amount,
          user: e.user,
          isBuy: e.is_buy,
        });
        if (e.is_buy) s.buyers.set(e.user, (s.buyers.get(e.user) ?? 0) + 1);
        s.lastTradeSlot = e.slot;
        const reserve = Number(BigInt(e.real_quote_reserves));
        if (reserve > s.peakReserve) s.peakReserve = reserve;
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0) {
          const price = vq / vt;
          if (price > s.peakPrice) s.peakPrice = price;
        }
        traded.add(e.mint);
      }
    }

    // ---- learn from fills: qualification, retries, realised buys ----
    for (const f of batch.fills) {
      const h = holdings.get(f.mint);
      if (f.side === 'buy' && f.status !== 'filled') {
        const sent = sentBuys.get(f.client_id);
        if (sent !== undefined && h !== undefined) {
          h.committedLamports -= sent.amount; // rejected/failed: capital freed
        }
      }
      sentBuys.delete(f.client_id);
      if (f.side === 'buy' && f.status === 'filled') {
        const spent = Number(BigInt(f.quote_lamports));
        if (spent >= 10_000_000) {
          qualBought.set(f.mint, (qualBought.get(f.mint) ?? 0) + spent);
        }
        if (h !== undefined) h.boughtLamports += spent;
      }
      if (f.side === 'sell') {
        if (h !== undefined) h.sellPending = false;
        if (f.status === 'filled' && (qualBought.get(f.mint) ?? 0) >= 10_000_000) {
          qualified.add(f.mint);
        }
        if (f.status !== 'filled' && h !== undefined) h.wantExit = true; // retry the door
      }
    }
    // Drop holdings the account no longer shows (closed, completed, flattened).
    for (const mint of [...holdings.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!pendingBuy) holdings.delete(mint);
      }
    }

    const committed = state.committedPositionCount();
    let positionSlots = maxPositions - committed;
    const mainHeld = [...holdings.values()].filter((h) => h.lane === 'main').length;
    let mainDeployed = [...holdings.values()]
      .filter((h) => h.lane === 'main')
      .reduce((sum, h) => sum + h.committedLamports, 0);

    // Drawdown guardrail defence: equity at curve-exit values, fees in.
    // The guardrail fails above 50% drawdown, so new main risk stops long
    // before that and open main positions are cut if equity keeps falling.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve !== undefined) {
        equity += exitValueLamports(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          pos.token_amount,
        );
      }
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdownHalt = equity < peakEquity * 0.66;
    const drawdownCut = equity < peakEquity * 0.58;

    const pushBuy = (mint: string, amount: number, lane: 'main' | 'qual'): boolean => {
      const cap = Number(state.maxBuyLamports(mint));
      const spend = Math.min(Math.floor(amount), cap);
      if (spend < 10_000_000) return false;
      if (orders.length >= maxOrders || free < spend + tx) return false;
      const isNew = !state.positions.has(mint) && !holdings.has(mint);
      if (isNew && positionSlots <= 0) return false;
      orderSeq += 1;
      const clientId = 'b' + orderSeq;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(spend),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: clientId,
      });
      sentBuys.set(clientId, { mint, amount: spend });
      free -= spend + tx;
      if (isNew) positionSlots -= 1;
      let h = holdings.get(mint);
      if (h === undefined) {
        h = {
          lane,
          boughtLamports: 0,
          committedLamports: 0,
          adds: 0,
          firstBuySlot: slot,
          lastAddSlot: slot,
          peakExitValue: 0,
          tookProfit: false,
          wantExit: false,
          sellPending: false,
        };
        holdings.set(mint, h);
      }
      h.committedLamports += spend;
      h.adds += 1;
      h.lastAddSlot = slot;
      if (lane === 'main') mainDeployed += spend;
      return true;
    };

    const pushSell = (mint: string, fraction: number): boolean => {
      const pos = state.positions.get(mint);
      const h = holdings.get(mint);
      if (pos === undefined || h === undefined || h.sellPending) return false;
      if (orders.length >= maxOrders || free < tx) return false;
      const tokens =
        fraction >= 1
          ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
      if (tokens <= 0n) return false;
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      free -= tx;
      h.sellPending = true;
      if (fraction >= 1) h.wantExit = true;
      return true;
    };

    // ---- exits first: the door always gets an order slot ----
    for (const [mint, h] of holdings) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports);
      const value = exitValueLamports(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      if (value > h.peakExitValue) h.peakExitValue = value;
      const age = slot - h.firstBuySlot;
      const s = statsFor(mint);
      const flow = summarise(s, slot);
      const reserve = Number(curve.real_quote_reserves);

      if (elapsedSec >= EXIT_ALL_SEC || h.wantExit || (drawdownCut && h.lane === 'main')) {
        pushSell(mint, 1);
        continue;
      }
      if (h.lane === 'qual') {
        if (age >= QUAL_HOLD_SLOTS || value >= cost || value < cost * 0.9) {
          pushSell(mint, 1);
        }
        continue;
      }
      // main lane
      const reversal =
        flow.net < -0.25 * SOL ||
        (s.peakReserve > 0 && reserve < s.peakReserve * 0.75 && age > 60);
      if (cost > 0 && value < cost * 0.78 && age > 30) {
        pushSell(mint, 1); // hard stop: thesis dead, capital back
      } else if (reversal && age > 45) {
        pushSell(mint, 1); // inflow reversed: door exit
      } else if (!h.tookProfit && cost > 0 && value >= cost * 3) {
        if (pushSell(mint, 0.6)) h.tookProfit = true; // bank most, ride the rest
      } else if (
        h.peakExitValue >= cost * 1.6 &&
        value < h.peakExitValue * (h.tookProfit ? 0.72 : 0.66)
      ) {
        pushSell(mint, 1); // trailing door off the peak exit value
      } else if (age > 9000 && value < cost * 1.1) {
        pushSell(mint, 1); // time stop: free the slot for a live coin
      }
    }

    if (elapsedSec >= STOP_BUYING_SEC) return orders;

    // ---- score this batch's traded coins for the main lane ----
    interface Candidate {
      mint: string;
      score: number;
      reserve: number;
      flow: FlowSummary;
    }
    const candidates: Candidate[] = [];
    for (const mint of traded) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves);
      if (reserve < MAIN_MIN_RESERVE || reserve > MAIN_MAX_RESERVE) continue;
      const s = statsFor(mint);
      const flow = summarise(s, slot);
      if (flow.net < 1.8 * SOL) continue;
      if (flow.uniqueBuyers < 7 || flow.buys < 10) continue;
      if (flow.buyVol < flow.sellVol * 2.4) continue;
      const vt = Number(curve.virtual_token_reserves);
      const price = vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
      const dip = s.peakPrice > 0 ? price / s.peakPrice : 1;
      if (dip > 0.98 || dip < 0.72) continue; // a dip, not a vertical, not a corpse
      // Prefer broad inflow into a still-small curve; a shallow dip off the
      // peak (buyers returning) beats chasing a vertical print.
      const dipBonus = dip <= 0.95 ? 1.35 : 1.0;
      const score =
        ((flow.net / SOL) * Math.min(flow.uniqueBuyers, 25) * dipBonus) /
        Math.sqrt(reserve / SOL);
      candidates.push({ mint, score, reserve, flow });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    // Pyramid winners we already hold before opening anything new.
    for (const c of candidates) {
      if (drawdownHalt) break;
      const h = holdings.get(c.mint);
      if (h === undefined || h.lane !== 'main' || h.wantExit) continue;
      if (slot - h.lastAddSlot < ADD_COOLDOWN_SLOTS) continue;
      if (h.adds >= 10) continue;
      if (h.committedLamports >= MAIN_PER_MINT_CAP) continue;
      if (mainDeployed >= MAIN_TOTAL_CAP) continue;
      const pos = state.positions.get(c.mint);
      const curve = state.curves.get(c.mint);
      if (pos === undefined || curve === undefined) continue;
      const value = exitValueLamports(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      const cost = Number(pos.cost_lamports);
      // Pyramid winners only: the position must already be working at
      // curve-exit value. Averaging into a loser is how the roll dies.
      if (cost <= 0 || value < cost * 1.12) continue;
      const room = Math.min(
        MAIN_PER_MINT_CAP - h.committedLamports,
        MAIN_TOTAL_CAP - mainDeployed,
      );
      pushBuy(c.mint, room, 'main');
    }

    // Open new main positions, boldly: the full size cap, every time.
    let mainSlots = MAIN_MAX_POSITIONS - mainHeld;
    for (const c of candidates) {
      if (drawdownHalt) break;
      if (mainSlots <= 0 || positionSlots <= 0) break;
      if (holdings.has(c.mint) || state.positions.has(c.mint)) continue;
      if (mainDeployed >= MAIN_TOTAL_CAP) break;
      const cap = Number(state.maxBuyLamports(c.mint));
      if (cap < 15_000_000) continue;
      if (pushBuy(c.mint, Math.min(cap, MAIN_PER_MINT_CAP), 'main')) mainSlots -= 1;
    }

    // ---- qualification lane: bank the 20-mint guardrail early and cheap ----
    if (qualified.size < QUAL_TARGET) {
      const urgent = elapsedSec > 4 * 3600;
      const qualHeld = [...holdings.values()].filter((h) => h.lane === 'qual').length;
      let qualSlots = (urgent ? maxPositions : 2) - qualHeld;
      // Keep one slot free for a main entry unless qualification is urgent
      // or the main lane is already full.
      const reserveForMain = !urgent && mainHeld < MAIN_MAX_POSITIONS ? 1 : 0;
      for (const mint of traded) {
        if (qualSlots <= 0 || positionSlots - reserveForMain <= 0) break;
        if (qualified.has(mint) || holdings.has(mint) || state.positions.has(mint)) {
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves);
        if (reserve < (urgent ? SOL : QUAL_MIN_RESERVE)) continue;
        const flow = summarise(statsFor(mint), slot);
        if (flow.buys < 3 || flow.net <= 0) continue;
        if (pushBuy(mint, QUAL_STAKE, 'qual')) qualSlots -= 1;
      }
    }

    return orders;
  },
});
