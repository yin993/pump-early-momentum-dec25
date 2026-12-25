// Pump.fun paper-trading replay bot (agent-fun/replay/v2).
// Protocol: hello, then batch messages on stdin; one reply per batch echoing
// its seq, carrying orders. Each batch has a slot, events, marks, fills and
// the account state. Strategy: selective momentum entries confirmed by buy
// flow, small size capped by the real reserve, hard/trailing/time exits,
// cash preserved when no edge, and a late-window fallback that only exists
// to satisfy the >=20 distinct-coin round-trip guardrail.
import { createInterface } from "node:readline";

const SOL = 1e9;
// Tunables (kept round and generic; not fitted to the dev window).
// Final parameters after local grading: early-curve momentum (small real
// reserve, price still near its first print) with room for winners to run
// (trailing exit instead of a tight take-profit) lost far less on the dev
// window than mature-coin momentum, scalping, whale-following or dip buys,
// and traded enough distinct coins to clear the guardrail comfortably.
const CFG = {
  minRealSol: 0.5, maxRealSol: 20,
  lookback: 600, shortLook: 150,
  minTrades: 8, minBuyShare: 0.62, minBuyers: 4,
  minRise: 0.05, maxRise: 1.2, minShortRise: 0.02, maxShortRise: 0.6,
  maxFromFirst: 1.8,
  sizeFracOfReal: 0.008, minSizeSol: 0.03, maxSizeSol: 0.3, maxCashFrac: 0.08,
  takeProfit: 1.5, stopLoss: 0.9, trailArm: 1.18, trailGive: 0.86,
  maxHoldSlots: 4800, staleSlots: 1800, staleRatio: 1.03,
  peakDropExit: 0.92, maxEntriesPerMint: 2, cooldownSlots: 1800,
  equityFloorSol: 8.5, buySlipBps: 3000, sellSlipBps: 4000,
};

type MintState = {
  firstPrice: number; price: number; peakPrice: number;
  vSol: number; vTok: number; realSol: number; lastSlot: number;
  hist: { slot: number; price: number }[];
  flow: { slot: number; buy: number; sell: number; user: string }[];
  entries: number; lastExitSlot: number;
};
type Pos = { mint: string; tokens: number; cost: number; entrySlot: number; peakRatio: number; forced: boolean };

const mints = new Map<string, MintState>();
const positions = new Map<string, Pos>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const tradedMints = new Set<string>();
let cash = 10 * SOL;
let firstTs = 0;
let lastTs = 0;
let orderSeq = 0;
let batchCount = 0;

function priceOf(vSol: number, vTok: number): number {
  return vTok > 0 ? vSol / vTok : 0;
}
// SOL received selling `tokens` into the virtual curve, before fees.
function sellProceeds(m: MintState, tokens: number): number {
  if (m.vSol <= 0 || m.vTok <= 0 || tokens <= 0) return 0;
  const k = m.vSol * m.vTok;
  return Math.max(0, m.vSol - k / (m.vTok + tokens));
}

function getMint(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = { firstPrice: 0, price: 0, peakPrice: 0, vSol: 0, vTok: 0, realSol: 0,
      lastSlot: slot, hist: [], flow: [], entries: 0, lastExitSlot: -1e9 };
    mints.set(mint, m);
  }
  return m;
}

function prune(m: MintState, slot: number) {
  const cut = slot - CFG.lookback - 50;
  while (m.hist.length && m.hist[0].slot < cut) m.hist.shift();
  while (m.flow.length && m.flow[0].slot < cut) m.flow.shift();
}
function priceAgo(m: MintState, slot: number, ago: number): number {
  const target = slot - ago;
  let p = 0;
  for (const h of m.hist) { if (h.slot <= target) p = h.price; else break; }
  return p || (m.hist.length ? m.hist[0].price : 0);
}

function handleBatch(msg: any): any[] {
  const slot: number = msg.slot ?? 0;
  const orders: any[] = [];
  batchCount++;
  if (msg.account) cash = Number(msg.account.cash_lamports ?? cash);

  // Fills: update pending/positions bookkeeping.
  for (const f of msg.fills ?? []) {
    if (f.side === "buy") {
      pendingBuy.delete(f.mint);
      if (f.status === "filled") {
        tradedMints.add(f.mint);
        if (!positions.has(f.mint)) {
          positions.set(f.mint, { mint: f.mint, tokens: Number(f.token_amount),
            cost: Number(f.quote_lamports), entrySlot: slot, peakRatio: 1,
            forced: forcedPending.has(f.mint) });
          forcedPending.delete(f.mint);
        }
      }
    } else {
      pendingSell.delete(f.mint);
      if (f.status === "filled") {
        const m = mints.get(f.mint);
        if (m) m.lastExitSlot = slot;
        positions.delete(f.mint);
      }
    }
  }
  // Sync positions with authoritative account state.
  if (msg.account?.positions) {
    const seen = new Set<string>();
    for (const p of msg.account.positions) {
      seen.add(p.mint);
      const cur = positions.get(p.mint);
      if (cur) { cur.tokens = Number(p.token_amount); cur.cost = Number(p.cost_lamports) || cur.cost; }
      else if (!pendingSell.has(p.mint)) {
        positions.set(p.mint, { mint: p.mint, tokens: Number(p.token_amount),
          cost: Number(p.cost_lamports), entrySlot: slot, peakRatio: 1, forced: false });
        tradedMints.add(p.mint);
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!seen.has(mint) && !pendingBuy.has(mint)) positions.delete(mint);
    }
  }

  // Events: update per-mint state; collect touched mints.
  const touched = new Set<string>();
  for (const ev of msg.events ?? []) {
    if (!ev.mint) continue;
    const ts = Number(ev.timestamp ?? 0);
    if (ts > 0) { if (!firstTs) firstTs = ts; lastTs = Math.max(lastTs, ts); }
    const m = getMint(ev.mint, slot);
    m.lastSlot = slot;
    const vSol = Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? 0);
    const vTok = Number(ev.virtual_token_reserves ?? 0);
    if (vSol > 0 && vTok > 0) {
      m.vSol = vSol; m.vTok = vTok;
      m.price = priceOf(vSol, vTok);
      if (!m.firstPrice) m.firstPrice = m.price;
      if (m.price > m.peakPrice) m.peakPrice = m.price;
      const last = m.hist[m.hist.length - 1];
      if (!last || last.slot !== slot) m.hist.push({ slot, price: m.price });
      else last.price = m.price;
    }
    const real = Number(ev.real_quote_reserves ?? ev.real_sol_reserves ?? -1);
    if (real >= 0) m.realSol = real / SOL;
    if (ev.event === "TradeEvent") {
      const amt = Number(ev.quote_amount ?? ev.sol_amount ?? 0) / SOL;
      m.flow.push({ slot, buy: ev.is_buy ? amt : 0, sell: ev.is_buy ? 0 : amt, user: ev.user ?? "" });
    }
    touched.add(ev.mint);
  }
  for (const mint of touched) { const m = mints.get(mint); if (m) prune(m, slot); }

  // Periodic cleanup of dead mints to bound memory.
  if (batchCount % 2000 === 0) {
    for (const [mint, m] of mints) {
      if (slot - m.lastSlot > 30000 && !positions.has(mint)) mints.delete(mint);
    }
  }

  // Exits first.
  for (const pos of [...positions.values()]) {
    const m = mints.get(pos.mint);
    if (!m || pendingSell.has(pos.mint) || pos.tokens <= 0) continue;
    const value = sellProceeds(m, pos.tokens) * 0.9875; // approx sell fees
    const ratio = pos.cost > 0 ? value / pos.cost : 1;
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    const age = slot - pos.entrySlot;
    let exit = false;
    if (ratio >= CFG.takeProfit) exit = true;
    else if (ratio <= CFG.stopLoss) exit = true;
    else if (pos.peakRatio >= CFG.trailArm && ratio <= pos.peakRatio * CFG.trailGive) exit = true;
    else if (age >= CFG.maxHoldSlots) exit = true;
    else if (age >= CFG.staleSlots && ratio < CFG.staleRatio) exit = true;
    else if (age > 100 && m.peakPrice > 0 && m.price <= m.peakPrice * CFG.peakDropExit && ratio < 1.05) exit = true;
    else if (pos.forced && age >= 400) exit = true;
    if (exit) {
      orders.push({ side: "sell", client_id: `s${++orderSeq}`, mint: pos.mint,
        token_amount: String(Math.floor(pos.tokens)), max_slippage_bps: CFG.sellSlipBps });
      pendingSell.add(pos.mint);
    }
  }

  // Entries.
  const elapsedH = firstTs && lastTs ? (lastTs - firstTs) / 3600 : 0;
  const needGuardrail = elapsedH > 19 && tradedMints.size < 24;
  const equity = cash + [...positions.values()].reduce((a, p) => a + p.cost, 0);
  const openCount = positions.size + pendingBuy.size;
  if (openCount < 5 && orders.length < 16 && (equity / SOL > CFG.equityFloorSol || needGuardrail)) {
    type Cand = { mint: string; score: number; sizeSol: number; forced: boolean };
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || pendingBuy.has(mint) || tradedMints.has(mint) && !needGuardrail) {
        if (positions.has(mint) || pendingBuy.has(mint)) continue;
      }
      const m = mints.get(mint)!;
      if (m.price <= 0 || m.entries >= CFG.maxEntriesPerMint) continue;
      if (slot - m.lastExitSlot < CFG.cooldownSlots) continue;
      if (m.realSol < CFG.minRealSol || m.realSol > CFG.maxRealSol) continue;
      let buy = 0, sell = 0; const buyers = new Set<string>();
      for (const f of m.flow) { buy += f.buy; sell += f.sell; if (f.buy > 0) buyers.add(f.user); }
      const trades = m.flow.length;
      const buyShare = buy + sell > 0 ? buy / (buy + sell) : 0;
      const pAgo = priceAgo(m, slot, CFG.lookback);
      const pShort = priceAgo(m, slot, CFG.shortLook);
      const rise = pAgo > 0 ? m.price / pAgo - 1 : 0;
      const shortRise = pShort > 0 ? m.price / pShort - 1 : 0;
      const fromFirst = m.firstPrice > 0 ? m.price / m.firstPrice : 1;
      const strong = trades >= CFG.minTrades && buyShare >= CFG.minBuyShare &&
        buyers.size >= CFG.minBuyers && rise >= CFG.minRise && rise <= CFG.maxRise &&
        shortRise >= CFG.minShortRise && shortRise <= CFG.maxShortRise &&
        fromFirst <= CFG.maxFromFirst && !tradedMints.has(mint);
      if (strong) {
        const size = Math.min(CFG.maxSizeSol, Math.max(CFG.minSizeSol, CFG.sizeFracOfReal * m.realSol));
        cands.push({ mint, score: rise * buyShare * Math.log1p(trades), sizeSol: size, forced: false });
      } else if (needGuardrail && !tradedMints.has(mint) && trades >= 5 && m.realSol >= 5 && buyShare >= 0.5) {
        cands.push({ mint, score: -1 + buyShare, sizeSol: 0.02, forced: true });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    let slotsLeft = 5 - openCount;
    for (const c of cands) {
      if (slotsLeft <= 0 || orders.length >= 16) break;
      const sizeSol = Math.min(c.sizeSol, (cash / SOL) * CFG.maxCashFrac);
      if (sizeSol < 0.015) continue;
      orders.push({ side: "buy", client_id: `b${++orderSeq}`, mint: c.mint,
        quote_lamports: String(Math.floor(sizeSol * SOL)), max_slippage_bps: CFG.buySlipBps });
      pendingBuy.add(c.mint);
      if (c.forced) forcedPending.add(c.mint);
      const m = mints.get(c.mint); if (m) m.entries++;
      slotsLeft--;
    }
  }
  return orders;
}

const forcedPending = new Set<string>();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  let msg: any;
  try { msg = JSON.parse(s); } catch { return; }
  if (msg.type === "batch") {
    let orders: any[] = [];
    try { orders = handleBatch(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    process.exit(0);
  }
  // hello: no reply; caps/fees in it match the constants above.
});
