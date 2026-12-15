// Breakout Rider: a pump.fun paper-trading bot for the replay harness.
//
// What the dev window taught, in plain words: buying a coin merely for
// crossing a reserve threshold loses money — the median coin dumps right
// after the crossing, and fees finish the job. The one pocket that held
// up was violent, confirmed momentum on an already-deep curve: a coin
// whose real reserves crossed 20 SOL recently, that now holds at least
// 35 SOL of real reserves, and whose price just lifted at least 65% in
// about ninety slots. That is not a launch snipe and not a dip buy; it is
// joining a breakout that has already proven it can pull serious SOL in.
// Entries are first-come-first-served by crossing time, never ranked by
// "hottest right now", because ranking by heat systematically buys tops.
// Exits are mechanical: a 25% stop, a trailing exit that arms at +20%
// and leaves on a 20% fall from the peak, a hard bank at 2.2x, and a
// time stop. Each mint is traded at most once.
//
// Protocol (agent-fun/replay/v2): the harness sends one "hello" line, then
// "batch" lines (events, marks, fills, account) and finally "done". For
// every batch we must answer exactly one reply line echoing its seq, with
// an "orders" array (possibly empty). Orders execute two slots later, so
// every decision here is made knowing the fill price will have moved.

import { createInterface } from "node:readline";

// ---- Tunable constants (chosen by reasoning, then checked on dev data) ----
const SOL = 1_000_000_000; // lamports per SOL
const MAX_POSITIONS = 5; // harness cap is also 5 open positions
const ORDER_SOL = 0.6; // target ticket; also capped by the reserve rule
const MIN_REAL_SOL = 20; // crossing level that starts a coin's eligibility clock
const MAX_REAL_SOL = 85; // above this the easy multiple is mostly gone
const MAX_AGE_SLOTS = 999999; // age is gated by the crossing clock instead
const WINDOW_SLOTS = 90; // rolling flow window, ~36 seconds of chain time
const MIN_BUYERS = 0; // distinct buyers inside the window
const MIN_BUY_SOL = 0; // buy flow inside the window, in SOL
const MIN_FLOW_RATIO = 0; // buy SOL / (sell SOL + epsilon)
const MIN_LIFT = 1.65; // minimum 90-slot price lift: only violent breakouts
const MAX_LIFT = 99; // no upper lift cap: strength is the signal
const STOP_LOSS = 0.75; // exit at -25% from entry price
const TRAIL_ARM = 1.2; // trailing exit arms after +20%
const TRAIL_DROP = 0.8; // then exit on a 20% fall from the peak
const HARD_TAKE = 2.2; // bank a 2.2x without asking questions
const MAX_HOLD_SLOTS = 1800; // ~12 minutes, then leave whatever is left
const COOLDOWN_SLOTS = 999999; // do not re-enter a mint we just left
const SLIPPAGE_BPS = 1800; // bonding curves move fast; allow 18%

type Flow = { slot: number; buy: number; sell: number; user: string };
type Coin = {
  bornSlot: number;
  price: number; // virtual SOL per virtual token, scaled
  realSol: number;
  flows: Flow[];
  priceHist: { slot: number; price: number }[];
  complete: boolean;
  prevReal: number;
  crossSlot: number; // slot real reserves first crossed MIN_REAL_SOL, -1 = never
  crossPrice: number;
};
type Position = {
  mint: string;
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  tokens: bigint;
  pending: boolean; // an order for this mint is already in flight
};

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const cooldownUntil = new Map<string, number>();
const tradedMints = new Set<string>();
let orderCounter = 0;
let cashLamports = 10 * SOL;
let lastSlot = 0;

function priceOf(vSol: string, vTok: string): number {
  const tok = Number(vTok);
  if (!tok) return 0;
  return Number(vSol) / tok;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { bornSlot: slot, price: 0, realSol: 0, flows: [], priceHist: [], complete: false, prevReal: 0, crossSlot: -1, crossPrice: 0 };
    coins.set(mint, c);
  }
  return c;
}

// Fold one batch of chain events into our per-coin state. TradeEvent gives
// post-trade reserves, which is the freshest price we will ever see, so it
// doubles as both the flow record and the mark.
function ingest(events: any[], slot: number): void {
  for (const ev of events) {
    if (ev.event === "CreateEvent") {
      const c = getCoin(ev.mint, ev.slot ?? slot);
      c.bornSlot = ev.slot ?? slot;
      c.price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
    } else if (ev.event === "TradeEvent") {
      const c = getCoin(ev.mint, ev.slot ?? slot);
      c.price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      c.prevReal = c.realSol;
      c.realSol = Number(ev.real_sol_reserves) / SOL;
      if (c.crossSlot < 0 && c.prevReal < MIN_REAL_SOL && c.realSol >= MIN_REAL_SOL) {
        c.crossSlot = ev.slot ?? slot;
        c.crossPrice = c.price;
      }
      const sol = Number(ev.sol_amount) / SOL;
      c.flows.push({
        slot: ev.slot ?? slot,
        buy: ev.is_buy ? sol : 0,
        sell: ev.is_buy ? 0 : sol,
        user: ev.user,
      });
      c.priceHist.push({ slot: ev.slot ?? slot, price: c.price });
    } else if (ev.event === "CompleteEvent") {
      const c = getCoin(ev.mint, ev.slot ?? slot);
      c.complete = true; // graduated: the curve is done, leave it alone
    }
  }
}

// Marks arrive for mints the harness tracks for us; treat them as price
// updates even when no trade printed in this batch.
function ingestMarks(marks: any[]): void {
  for (const m of marks || []) {
    const c = getCoin(m.mint, m.slot);
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) c.price = p;
    c.realSol = Number(m.real_quote_reserves) / SOL;
  }
}

// Fills tell us what actually happened to our orders two slots after we
// asked. The account snapshot in the same batch is the ground truth for
// cash and token balances, so positions are reconciled from it, not from
// our hopes.
function reconcile(account: any, fills: any[], slot: number): void {
  if (account) {
    cashLamports = Number(account.cash_lamports);
    const held = new Set<string>();
    for (const p of account.positions || []) {
      held.add(p.mint);
      const pos = positions.get(p.mint);
      if (pos) pos.tokens = BigInt(p.token_amount);
    }
    for (const [mint, pos] of [...positions]) {
      if (!held.has(mint) && !pos.pending) positions.delete(mint);
    }
  }
  for (const f of fills || []) {
    const pos = positions.get(f.mint);
    if (f.status === "filled" && f.side === "buy") {
      tradedMints.add(f.mint);
      if (pos) {
        pos.pending = false;
        pos.tokens = BigInt(f.token_amount);
        // Entry price must be what we actually paid per token, not the
        // market price when the fill is reported: two slots of latency on
        // a hot curve can move the mark far from our cost, and measuring
        // exits against the mark would stop us out of winning trades.
        if (Number(f.token_amount) > 0) {
          pos.entryPrice = Number(f.quote_lamports) / Number(f.token_amount);
          pos.peakPrice = Math.max(pos.peakPrice, pos.entryPrice);
        }
      }
    } else if (f.status === "filled" && f.side === "sell") {
      positions.delete(f.mint);
      cooldownUntil.set(f.mint, slot + COOLDOWN_SLOTS);
    } else if (pos) {
      // Rejected or failed: free the slot so we can decide again cleanly.
      if (f.side === "buy" && pos.tokens === 0n) positions.delete(f.mint);
      else pos.pending = false;
    }
  }
}

// Score a coin's recent flow. Returns null when the coin is not a candidate;
// otherwise a ranking number where bigger means stronger second-wave demand.
function candidateScore(c: Coin, slot: number): number | null {
  if (c.complete || c.price <= 0) return null;
  if (c.crossSlot < 0 || slot - c.crossSlot > 900) return null;
  if (c.realSol < 35) return null;
  
  if (slot - c.bornSlot > MAX_AGE_SLOTS) return null;
  if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) return null;
  // Prune the rolling window in place; flows are append-only and sorted.
  while (c.flows.length && c.flows[0].slot < slot - WINDOW_SLOTS) c.flows.shift();
  while (c.priceHist.length && c.priceHist[0].slot < slot - WINDOW_SLOTS) c.priceHist.shift();
  let buy = 0, sell = 0;
  const buyers = new Set<string>();
  for (const f of c.flows) {
    buy += f.buy; sell += f.sell;
    if (f.buy > 0) buyers.add(f.user);
  }
  if (buyers.size < MIN_BUYERS) return null;
  if (buy < MIN_BUY_SOL) return null;
  if (buy / (sell + 0.05) < MIN_FLOW_RATIO) return null;
  const base = c.priceHist.length ? c.priceHist[0].price : c.price;
  if (base <= 0) return null;
  const lift = c.price / base;
  if (lift < MIN_LIFT || lift > MAX_LIFT) return null;
  // Rank by breadth of demand first, then flow, then a gentle lift bonus:
  // many small buyers is a crowd, one whale is an exit waiting to happen.
  return -c.crossSlot; // first come, first served: no chasing the hottest top
}

function decide(slot: number): any[] {
  const orders: any[] = [];
  // Exits first: freeing a slot (and banking PnL) beats any new entry.
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || pos.pending || pos.tokens === 0n || pos.entryPrice <= 0) continue;
    if (c.price > pos.peakPrice) pos.peakPrice = c.price;
    const ratio = c.price / pos.entryPrice;
    const peakRatio = pos.peakPrice / pos.entryPrice;
    const aged = slot - pos.entrySlot > MAX_HOLD_SLOTS;
    const stop = ratio <= STOP_LOSS;
    const trail = peakRatio >= TRAIL_ARM && c.price <= pos.peakPrice * TRAIL_DROP;
    const take = ratio >= HARD_TAKE;
    if (stop || trail || take || aged || c.complete) {
      orders.push({
        side: "sell",
        client_id: `s${orderCounter++}`,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pos.pending = true;
    }
  }
  // Entries: fill free slots with the strongest candidates this batch.
  const free = MAX_POSITIONS - positions.size;
  if (free > 0 && orders.length < 16) {
    const ranked: { mint: string; score: number; realSol: number }[] = [];
    for (const [mint, c] of coins) {
      if (positions.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      const s = candidateScore(c, slot);
      if (s !== null) ranked.push({ mint, score: s, realSol: c.realSol });
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const r of ranked.slice(0, free)) {
      // Harness cap: one order may be at most 1% of the real reserve.
      const capSol = r.realSol * 0.0095;
      const ticket = Math.min(ORDER_SOL, capSol, (cashLamports / SOL) * 0.9);
      if (ticket < 0.02) continue; // below this, fees eat the idea
      orders.push({
        side: "buy",
        client_id: `b${orderCounter++}`,
        mint: r.mint,
        quote_lamports: String(Math.floor(ticket * SOL)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      const c = coins.get(r.mint)!;
      positions.set(r.mint, {
        mint: r.mint,
        entryPrice: c.price,
        entrySlot: slot,
        peakPrice: c.price,
        tokens: 0n,
        pending: true,
      });
      cashLamports -= Math.floor(ticket * SOL);
      if (orders.length >= 16) break;
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line: string) => {
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    if (msg.capital?.lamports) cashLamports = Number(msg.capital.lamports);
    return; // hello needs no reply; only batches do
  }
  if (msg.type === "done") { process.exit(0); }
  if (msg.type !== "batch") return;
  lastSlot = msg.slot ?? lastSlot;
  ingest(msg.events || [], lastSlot);
  ingestMarks(msg.marks || []);
  reconcile(msg.account, msg.fills || [], lastSlot);
  const orders = decide(lastSlot);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});
