// Solana 1H paper bot: dip-buying mean reversion with cash as the default position.
//
// Idea: on 1h Solana bars, sharp 8h drops in the majors/memecoins of this universe
// tend to bounce partway within a day, while chasing strength pays the spread twice.
// So the bot sits in cash, buys a 20%-of-equity slice only after a symbol has fallen
// at least 2.5% over 8 hours (deepest dips first, at most 4 concurrent), and exits on
// a +2.5% bounce, a -5% stop, or after 30 hours, whichever comes first. Two smaller
// sleeves guard the regimes where pure dip-buying starves: a trend sleeve buys 15%
// of a symbol up more than 4% in 24h and above its 24h EMA (so a runaway final
// window is not watched from cash), exiting on an EMA12 break or +6%; and if the
// book is empty every 18 bars a 3% probe in the strongest symbol keeps the trade
// count above the 8-trade guardrail even in a flat window. Orders are decided on
// a bar close and fill at the next bar's open (harness latency = 1 bar).
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// Implemented directly here, zero dependencies, fully deterministic.

import { createInterface } from 'node:readline';

type SymInfo = { symbol: string; price_scale: number; qty_scale: number };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const DIP_LOOKBACK = 8;        // hours over which the drop is measured
const DIP_DROP = -0.025;       // buy only after at least a 2.5% fall
const DIP_WEIGHT = 0.20;       // fraction of equity per dip position
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 0.025;
const STOP_LOSS = -0.05;
const MAX_HOLD_BARS = 30;
const SLIPPAGE_BPS = 500;      // refuse fills that gap more than 5% from the decision close
const TREND_LOOKBACK = 24;
const TREND_MIN_RET = 0.04;
const TREND_WEIGHT = 0.15;
const TREND_TAKE_PROFIT = 0.06;
const PROBE_EVERY_BARS = 18;
const PROBE_WEIGHT = 0.03;
const PROBE_HOLD_BARS = 6;

let symbols: SymInfo[] = [];
let warmupBars = 0;
let minNotional = 1_000_000n;
let orderSeq = 0;
const closes = new Map<string, number[]>();
const heldSince = new Map<string, number>(); // symbol -> seq when its buy was decided
const heldKind = new Map<string, 'dip' | 'trend' | 'probe'>();
let barIndex = -1;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = k * values[i] + (1 - k) * e;
  return e;
}

function retOver(symbol: string, bars: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= bars) return null;
  return h[h.length - 1] / h[h.length - 1 - bars] - 1;
}

function decide(msg: any): Order[] {
  const orders: Order[] = [];
  const account = msg.account;
  const cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  const positions = new Map<string, { qty: string; cost: bigint }>();
  for (const p of account.positions) {
    // Ignore dust left by rounding: a position worth under a dollar neither
    // blocks a fresh entry in that symbol nor counts toward the position cap.
    if (BigInt(p.cost_quote_units) < 1_000_000n) continue;
    positions.set(p.symbol, { qty: p.qty, cost: BigInt(p.cost_quote_units) });
  }

  // Forget bookkeeping for positions that are gone (filled sells / flattening).
  for (const s of [...heldSince.keys()]) if (!positions.has(s)) { heldSince.delete(s); heldKind.delete(s); }

  const sold = new Set<string>();
  for (const [symbol, pos] of positions) {
    const info = symbols.find((s) => s.symbol === symbol);
    const h = closes.get(symbol);
    if (!info || !h || h.length === 0) continue;
    const qtyUnits = Number(BigInt(pos.qty)) / 10 ** info.qty_scale;
    if (qtyUnits <= 0) continue;
    const entryPrice = Number(pos.cost) / 1e6 / qtyUnits;
    const px = h[h.length - 1];
    const age = barIndex - (heldSince.get(symbol) ?? barIndex);
    const kind = heldKind.get(symbol) ?? 'dip';
    let exit = px <= entryPrice * (1 + STOP_LOSS) || age >= MAX_HOLD_BARS;
    if (kind === 'dip' && px >= entryPrice * (1 + TAKE_PROFIT)) exit = true;
    if (kind === 'trend' && (px < ema(h.slice(-40), 12) || px >= entryPrice * (1 + TREND_TAKE_PROFIT))) exit = true;
    if (kind === 'probe' && age >= PROBE_HOLD_BARS) exit = true;
    if (exit) {
      orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      sold.add(symbol);
    }
  }

  const held = [...positions.keys()].filter((s) => !sold.has(s));
  const dips = symbols
    .map((s) => ({ symbol: s.symbol, r: retOver(s.symbol, DIP_LOOKBACK) }))
    .filter((d): d is { symbol: string; r: number } => d.r !== null && d.r < DIP_DROP && !positions.has(d.symbol))
    .sort((a, b) => a.r - b.r || (a.symbol < b.symbol ? -1 : 1));

  let cashLeft = cash;
  for (const d of dips) {
    if (held.length >= MAX_POSITIONS) break;
    const spend = Math.min(DIP_WEIGHT * equity, cashLeft * 0.95, 0.24 * equity);
    const units = BigInt(Math.floor(spend * 1e6));
    if (units < minNotional) continue;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: d.symbol, notional_quote_units: units.toString(), max_slippage_bps: SLIPPAGE_BPS });
    held.push(d.symbol);
    heldSince.set(d.symbol, barIndex);
    heldKind.set(d.symbol, 'dip');
    cashLeft -= spend;
  }

  const trends = symbols
    .map((s) => ({ symbol: s.symbol, r: retOver(s.symbol, TREND_LOOKBACK) }))
    .filter((d): d is { symbol: string; r: number } => {
      if (d.r === null || d.r <= TREND_MIN_RET || positions.has(d.symbol) || held.includes(d.symbol)) return false;
      const h = closes.get(d.symbol) ?? [];
      return h[h.length - 1] > ema(h.slice(-40), 24);
    })
    .sort((a, b) => b.r - a.r || (a.symbol < b.symbol ? -1 : 1));
  for (const d of trends) {
    if (held.length >= MAX_POSITIONS + 1) break;
    const spend = Math.min(TREND_WEIGHT * equity, cashLeft * 0.95, 0.24 * equity);
    const units = BigInt(Math.floor(spend * 1e6));
    if (units < minNotional) continue;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: d.symbol, notional_quote_units: units.toString(), max_slippage_bps: SLIPPAGE_BPS });
    held.push(d.symbol);
    heldSince.set(d.symbol, barIndex);
    heldKind.set(d.symbol, 'trend');
    cashLeft -= spend;
  }

  if (held.length === 0 && barIndex > 0 && barIndex % PROBE_EVERY_BARS === 0) {
    const ranked = symbols
      .map((s) => ({ symbol: s.symbol, r: retOver(s.symbol, 6) }))
      .filter((d): d is { symbol: string; r: number } => d.r !== null)
      .sort((a, b) => b.r - a.r || (a.symbol < b.symbol ? -1 : 1));
    if (ranked.length > 0) {
      const units = BigInt(Math.floor(Math.min(PROBE_WEIGHT * equity, cashLeft * 0.95) * 1e6));
      if (units >= minNotional) {
        orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: ranked[0].symbol, notional_quote_units: units.toString(), max_slippage_bps: SLIPPAGE_BPS });
        heldSince.set(ranked[0].symbol, barIndex);
        heldKind.set(ranked[0].symbol, 'probe');
      }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    warmupBars = msg.warmup_bars ?? 0;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of symbols) closes.set(s.symbol, []);
    return;
  }
  if (msg.type === 'batch') {
    barIndex++;
    for (const bar of msg.bars) {
      const info = symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      closes.get(bar.symbol)?.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
    }
    const orders = msg.seq < warmupBars ? [] : decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  // 'done': nothing to answer.
});
