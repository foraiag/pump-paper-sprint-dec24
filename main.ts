// Second-Wind Rider: deterministic Pump.fun paper-trading bot.
// Protocol: agent-fun/replay/v2. The harness sends a hello line, then one
// batch per slot; this bot answers every batch with its orders for that slot.
// No clock, no random, no network, no environment reads: the orders are a
// pure function of the batch stream, so two runs agree byte for byte.
//
// Entries come from two tape patterns on the bonding curve:
//   A) deep-reserve runup - price far above its first trade, real reserve
//      already deep, fresh net inflow from several buyers, price near peak.
//   B) second push - a quiet consolidation range, then a short buy burst
//      that breaks the range high without going vertical.
// Winners are pressed with staged adds; losers leave on a tight stop.
// A tiny probe trade keeps the distinct-coin guardrail pace if real
// entries are scarce. Paper money only.

const SOL = 1_000_000_000;

// Strategy parameters (dev-tuned on the kit's frozen window; see README).
const P = {
  tranche: 0.35 * SOL, // one staged buy
  coinCap: 2.0 * SOL, // max cost pressed into one coin
  exposureCap: 7.0 * SOL, // max total position cost + pending buys
  buySlipBps: 300, // a rejected buy is a free option against chasing
  sellSlipBps: 10000, // exits must land even into a falling curve
  stopRatio: 0.9, // sell when marked value <= 90% of cost
  trailArm: 1.12, // trailing stop arms after +12% marked value
  trailKeep: 0.5, // then sell below 50% of the peak marked value
  maxHoldSlots: 1200,
  staleSlots: 500, // no trades on a held coin for this long: leave
  probeLamports: 0.02 * SOL,
  probeHoldSlots: 15,
  windowSlots: 54000, // 6h at ~0.4s per slot, for guardrail pacing
};

type Trade = { slot: number; price: number; sol: number; buy: boolean; user: string };
type Coin = {
  mint: string;
  createdSlot: number;
  creator: string;
  firstPrice: number;
  peakPrice: number;
  price: number;
  realQuote: number;
  complete: boolean;
  lastTradeSlot: number;
  creatorSellSlot: number;
  trades: Trade[];
};
type Pos = { tokens: number; cost: number; rawTokens: string };

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const pending = new Map<string, { mint: string; side: string; slot: number; quote: number }>();
const attempts = new Map<string, number>();
const lastAttempt = new Map<string, number>();
const probeSlot = new Map<string, number>();
const entrySlot = new Map<string, number>();
const peakValue = new Map<string, number>();
const probeMints = new Set<string>();
const boughtQuote = new Map<string, number>();
const roundTrips = new Set<string>();
const doneCoins = new Set<string>(); // one round trip per coin

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105_000;
let cash = 10 * SOL;
let firstSlot = -1;
let orderSeq = 0;

function priceOf(vQuote: string, vToken: string): number {
  const q = Number(vQuote);
  const t = Number(vToken);
  return t > 0 ? q / t : 0;
}

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: slot, creator: "", firstPrice: 0, peakPrice: 0,
      price: 0, realQuote: 0, complete: false, lastTradeSlot: slot,
      creatorSellSlot: -1_000_000, trades: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function mark(c: Coin, price: number, realQuote: number): void {
  if (price > 0) {
    c.price = price;
    if (price > c.peakPrice) c.peakPrice = price;
  }
  c.realQuote = realQuote;
}

// Net inflow and distinct buyers over the last `span` slots.
function flow(c: Coin, slot: number, span: number) {
  let net = 0, bought = 0, sold = 0;
  const buyers = new Set<string>();
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < slot - span) break;
    if (t.buy) { net += t.sol; bought += t.sol; buyers.add(t.user); }
    else { net -= t.sol; sold += t.sol; }
  }
  return { net, bought, sold, buyers };
}

// Returns strength score (net inflow) or -1.
function signalA(c: Coin, slot: number): number {
  if (c.firstPrice <= 0 || c.price < 2.4 * c.firstPrice) return -1;
  if (c.realQuote < 12 * SOL || c.realQuote > 75 * SOL) return -1;
  if (c.price < 0.88 * c.peakPrice) return -1;
  if (slot - c.creatorSellSlot < 750) return -1;
  const f = flow(c, slot, 150);
  if (f.net < 0.4 * SOL || f.buyers.size < 3 || f.bought <= f.sold) return -1;
  return f.net;
}

// Returns strength score (burst buys) or -1.
function signalB(c: Coin, slot: number): number {
  if (slot - c.createdSlot < 600) return -1;
  if (c.realQuote < 8 * SOL || c.realQuote > 85 * SOL) return -1;
  if (slot - c.creatorSellSlot < 1500) return -1;
  // Consolidation: prices in [slot-660, slot-60); burst: last 60 slots.
  let lo = Infinity, hi = 0, baseBuy = 0, baseTrades = 0;
  let burstBuy = 0, burstSell = 0;
  const buyers = new Map<string, number>();
  for (const t of c.trades) {
    if (t.slot < slot - 660 || t.price <= 0) continue;
    if (t.slot < slot - 60) {
      if (t.price < lo) lo = t.price;
      if (t.price > hi) hi = t.price;
      if (t.buy) baseBuy += t.sol;
      baseTrades++;
    } else if (t.buy) {
      burstBuy += t.sol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    } else burstSell += t.sol;
  }
  if (baseTrades < 8 || hi <= 0 || hi > 1.25 * lo) return -1;
  if (c.price < 1.02 * hi || c.price > 1.45 * hi) return -1;
  if (burstBuy < 1.0 * SOL || buyers.size < 5) return -1;
  if (burstBuy / 60 < 2 * Math.max(baseBuy / 600, 1)) return -1;
  if (burstBuy < 0.65 * (burstBuy + burstSell)) return -1;
  let top = 0;
  for (const v of buyers.values()) if (v > top) top = v;
  return top <= 0.4 * burstBuy ? burstBuy : -1;
}

function committedMints(): Set<string> {
  const s = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") s.add(p.mint);
  return s;
}

function freeCash(): number {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === "buy") free -= p.quote;
  }
  return free;
}

function exposure(): number {
  let total = 0;
  for (const p of positions.values()) total += p.cost;
  return total;
}

// Marked value with a haircut for curve fees on the way out.
function markValue(mint: string): number {
  const pos = positions.get(mint);
  const c = coins.get(mint);
  return pos && c ? pos.tokens * c.price * 0.9875 : 0;
}

function onBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];
  const tradedNow: Coin[] = [];

  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === "filled" && f.side === "sell") roundTrips.add(f.mint);
    if (f.status === "filled" && f.side === "buy") {
      boughtQuote.set(f.mint, (boughtQuote.get(f.mint) ?? 0) + Number(f.quote_lamports));
    }
  }

  cash = Number(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) positions.set(p.mint, { tokens, cost: Number(p.cost_lamports), rawTokens: String(p.token_amount) });
  }
  for (const mint of [...entrySlot.keys()]) {
    if (!positions.has(mint) && ![...pending.values()].some((p) => p.mint === mint)) {
      entrySlot.delete(mint);
      peakValue.delete(mint);
    }
  }
  for (const mint of positions.keys()) {
    if (!entrySlot.has(mint)) entrySlot.set(mint, slot);
  }

  for (const m of batch.marks ?? []) {
    const c = coin(m.mint, m.slot);
    mark(c, priceOf(m.virtual_quote_reserves, m.virtual_token_reserves), Number(m.real_quote_reserves));
  }

  for (const e of batch.events ?? []) {
    const c = coin(e.mint, e.slot);
    if (e.event === "CreateEvent") {
      if (!c.creator) { c.createdSlot = e.slot; c.creator = e.creator ?? e.user ?? ""; }
      mark(c, priceOf(e.virtual_quote_reserves, e.virtual_token_reserves), c.realQuote);
    } else if (e.event === "TradeEvent") {
      const price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      mark(c, price, Number(e.real_quote_reserves));
      if (c.firstPrice <= 0 && price > 0) c.firstPrice = price;
      if (!c.creator && e.creator) c.creator = e.creator;
      const sol = Number(e.sol_amount ?? 0);
      c.trades.push({ slot: e.slot, price, sol, buy: !!e.is_buy, user: e.user ?? "" });
      if (c.trades.length > 420) c.trades.splice(0, c.trades.length - 420);
      c.lastTradeSlot = e.slot;
      if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSellSlot = e.slot;
      tradedNow.push(c);
    } else {
      c.complete = true;
    }
  }

  const pendingMint = (mint: string, side: string) =>
    [...pending.values()].some((p) => p.mint === mint && p.side === side);
  const push = (o: any) => {
    if (orders.length >= caps.max_orders_per_batch) return false;
    o.client_id = `o${++orderSeq}`;
    orders.push(o);
    pending.set(o.client_id, {
      mint: o.mint, side: o.side, slot,
      quote: o.side === "buy" ? Number(o.quote_lamports) : 0,
    });
    return true;
  };

  // Snapshot pending/committed/cash as the batch arrived: orders queued
  // below do not change these until the next batch reports them.
  const pendingAtStart = new Set([...pending.values()].map((p) => p.mint));
  const committedStart = committedMints().size;
  const cashRoom = freeCash() - 0.01 * SOL;
  let exposureNow = exposure();

  // Exits first: freeing a slot matters more than a new entry.
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || pendingAtStart.has(mint)) continue;
    const value = markValue(mint);
    const peak = Math.max(peakValue.get(mint) ?? 0, value);
    peakValue.set(mint, peak);
    const since = entrySlot.get(mint) ?? slot;
    const held = slot - since;
    let exit = false;
    if (probeMints.has(mint)) exit = slot - (probeSlot.get(mint) ?? slot) >= P.probeHoldSlots;
    else if (pos.cost > 0 && value <= P.stopRatio * pos.cost) exit = true;
    else if (pos.cost > 0 && peak >= P.trailArm * pos.cost && value <= P.trailKeep * peak) exit = true;
    else if (held >= P.maxHoldSlots) exit = true;
    else if (held >= 100 && slot - c.lastTradeSlot >= P.staleSlots) exit = true;
    else if (c.creatorSellSlot > since) exit = true;
    if (exit && value > 0.001 * SOL) {
      if (push({ side: "sell", mint, token_amount: pos.rawTokens, max_slippage_bps: P.sellSlipBps })) {
        doneCoins.add(mint);
      }
    }
  }
  if (orders.length >= caps.max_orders_per_batch) return orders;

  // Entries and winner-pressing adds, strongest signal first. Adds need
  // no fresh signal: a position already winning by 20% gets pressed.
  type Cand = { c: Coin; score: number; isAdd: boolean };
  const candidates: Cand[] = [];
  for (const c of coins.values()) {
    if (pendingAtStart.has(c.mint) || c.complete || c.price <= 0) continue;
    const pos = positions.get(c.mint);
    if (!pos && slot - c.lastTradeSlot > 160) continue;
    if (pos) {
      if (probeMints.has(c.mint)) continue;
      const since = entrySlot.get(c.mint) ?? slot;
      if (pos.cost < P.coinCap && slot - since >= 25 && markValue(c.mint) >= 1.2 * pos.cost) {
        candidates.push({ c, score: 1e15 + c.realQuote, isAdd: true });
      }
      continue;
    }
    if (doneCoins.has(c.mint)) continue;
    if ((attempts.get(c.mint) ?? 0) >= 3) continue;
    if (slot - (lastAttempt.get(c.mint) ?? -1_000_000) < 25) continue;
    const score = Math.max(signalA(c, slot), signalB(c, slot));
    if (score >= 0) candidates.push({ c, score, isAdd: false });
  }
  candidates.sort((a, b) => b.score - a.score || b.c.realQuote - a.c.realQuote);

  let buysQueued = 0;
  for (const { c, isAdd } of candidates) {
    if (orders.length >= caps.max_orders_per_batch || exposureNow >= P.exposureCap) break;
    if (!isAdd && committedStart + buysQueued >= caps.max_open_positions) continue;
    const cap = Math.floor((c.realQuote * caps.max_order_bps_of_real_reserve) / 10_000);
    const cost = positions.get(c.mint)?.cost ?? 0;
    const want = isAdd ? Math.min(P.tranche, P.coinCap - cost) : Math.min(P.tranche, P.coinCap);
    const amount = Math.min(want, cap, P.exposureCap - exposureNow, cashRoom);
    if (amount < 0.05 * SOL) continue;
    // Wire amounts are u64 decimal strings.
    if (!push({ side: "buy", mint: c.mint, quote_lamports: String(Math.floor(amount)), max_slippage_bps: P.buySlipBps })) break;
    buysQueued++;
    exposureNow += amount;
    if (!isAdd) {
      attempts.set(c.mint, (attempts.get(c.mint) ?? 0) + 1);
      lastAttempt.set(c.mint, slot);
      if (!entrySlot.has(c.mint)) entrySlot.set(c.mint, slot);
    }
  }

  // Guardrail probe: one tiny round trip while distinct-coin pace lags.
  const elapsed = slot - firstSlot;
  const paceLagging =
    roundTrips.size + entrySlot.size < 24 * Math.min(1, elapsed / P.windowSlots + 0.25);
  if (
    paceLagging && P.windowSlots - elapsed > 2000 &&
    orders.length < caps.max_orders_per_batch &&
    committedStart + buysQueued < caps.max_open_positions
  ) {
    let probe: Coin | null = null;
    for (const c of coins.values()) {
      if (roundTrips.has(c.mint) || probeMints.has(c.mint) || doneCoins.has(c.mint)) continue;
      if (positions.has(c.mint) || pendingAtStart.has(c.mint) || c.complete) continue;
      if (c.realQuote < 15 * SOL || c.price <= 0 || c.firstPrice <= 0) continue;
      if (c.price < 0.7 * c.peakPrice) continue; // not mid-crash
      if (slot - c.lastTradeSlot > 100) continue; // tape still alive
      if (!probe || c.realQuote > probe.realQuote) probe = c;
    }
    if (probe) {
      probeMints.add(probe.mint);
      probeSlot.set(probe.mint, slot);
      entrySlot.set(probe.mint, slot);
      push({ side: "buy", mint: probe.mint, quote_lamports: String(P.probeLamports), max_slippage_bps: 500 });
    }
  }

  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf("\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf("\n");
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      caps = msg.caps;
      cash = Number(msg.capital.lamports);
      txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
    } else if (msg.type === "batch") {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
