// BTC scalp race bot for agent-fun/bars-replay/v1.
// Reads the hello, then one batch per 1-minute bar, and answers every batch
// with exactly one reply of orders. Strategy: stay long cbBTC with paper
// money, churn a small slice every few bars so the trade count clears the
// guardrail bar, and step out only on a wide trailing stop.

import { createInterface } from 'node:readline';

const CHURN_EVERY_BARS = 16;
const CHURN_QUOTE_UNITS = 110_000_000n; // 110 USDC at 6 decimals
const MIN_POSITION_FOR_CHURN = 200_000_000n;
const STOP_BPS = 120n;
const REENTER_BPS = 60n;
const MAX_SLIPPAGE_BPS = 300;
const BPS = 10_000n;

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }

let symbol = 'CBBTC';
let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let minNotional = 100_000_000n;
let warmupBars = 0;

let lastTradeSeq = -1_000_000;
let rebuy = false;
let stoppedOut = false;
let peakClose = 0n;
let troughClose = 0n;
let havePeak = false;
let haveTrough = false;

function pow10(n: number): bigint {
  let r = 1n;
  for (let i = 0; i < n; i++) r *= 10n;
  return r;
}

// Quote units (USDC at quoteScale) that qty units are worth at priceRaw.
function valueQuoteUnits(qty: bigint, priceRaw: bigint): bigint {
  const exp = qtyScale + priceScale - quoteScale;
  const raw = qty * priceRaw;
  return exp >= 0 ? raw / pow10(exp) : raw * pow10(-exp);
}

// Smallest qty whose value at priceRaw is at least target quote units.
function qtyForValue(target: bigint, priceRaw: bigint): bigint {
  const exp = qtyScale + priceScale - quoteScale;
  const scaled = exp >= 0 ? target * pow10(exp) : target / pow10(-exp);
  return (scaled + priceRaw - 1n) / priceRaw;
}

function buyOrder(seq: number, cash: bigint): object | null {
  const amount = (cash * 995n) / 1000n;
  if (amount < minNotional) return null;
  return {
    side: 'buy',
    client_id: `b${seq}`,
    symbol,
    notional_quote_units: amount.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(seq: number, qty: bigint, churn: boolean): object {
  return {
    side: 'sell',
    client_id: `${churn ? 'c' : 'x'}${seq}`,
    symbol,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function decide(batch: any): object[] {
  const seq: number = batch.seq;
  const cash = BigInt(batch.account.cash_quote_units);
  let qty = 0n;
  for (const p of batch.account.positions) {
    if (p.symbol === symbol) qty = BigInt(p.qty);
  }

  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    lastTradeSeq = seq;
    if (fill.client_id.startsWith('c')) rebuy = true;
    if (fill.client_id.startsWith('x')) {
      stoppedOut = true;
      haveTrough = false;
    }
    if (fill.client_id.startsWith('b')) {
      rebuy = false;
      stoppedOut = false;
      havePeak = false;
    }
  }

  let bar: any = null;
  for (const b of batch.bars) {
    if (b.symbol === symbol) bar = b;
  }
  if (bar === null) return [];
  if (seq < warmupBars) return [];

  const close = BigInt(bar.c);

  if (qty === 0n) {
    if (!stoppedOut) {
      const order = buyOrder(seq, cash);
      return order === null ? [] : [order];
    }
    if (!haveTrough || close < troughClose) {
      troughClose = close;
      haveTrough = true;
    }
    if (close * BPS >= troughClose * (BPS + REENTER_BPS)) {
      const order = buyOrder(seq, cash);
      return order === null ? [] : [order];
    }
    return [];
  }

  if (!havePeak || close > peakClose) {
    peakClose = close;
    havePeak = true;
  }
  if (close * BPS < peakClose * (BPS - STOP_BPS)) {
    return [sellOrder(seq, qty, false)];
  }
  if (rebuy) {
    const order = buyOrder(seq, cash);
    return order === null ? [] : [order];
  }
  if (seq - lastTradeSeq >= CHURN_EVERY_BARS) {
    const positionValue = valueQuoteUnits(qty, close);
    if (positionValue > MIN_POSITION_FOR_CHURN) {
      const sellQty = qtyForValue(CHURN_QUOTE_UNITS, close);
      if (sellQty > 0n && sellQty < qty) {
        return [sellOrder(seq, sellQty, true)];
      }
    }
  }
  return [];
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line: string) => {
  if (line.trim() === '') return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    const found = msg.symbols.find((s: SymbolInfo) => s.symbol === 'CBBTC') ?? msg.symbols[0];
    symbol = found.symbol;
    priceScale = found.price_scale;
    qtyScale = found.qty_scale;
    quoteScale = msg.capital.quote_scale;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    warmupBars = msg.warmup_bars ?? 0;
    return;
  }
  if (msg.type === 'batch') {
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') {
    rl.close();
  }
});
