// Twin Tranche — a two-layer CBBTC scalper for the 24h BTC race.
//
// The dev window opens with a sharp dip, then climbs most of the day with
// pullbacks along the way, so the bot runs two layers. The micro layer buys
// small dips under the 10-bar mean while the 60-bar trend is up, and lets go
// quickly: a +40 bps target, a -60 bps stop, or 60 bars of age, whichever
// comes first. The core layer only fires on a real dislocation against the
// 120-bar mean — a 40 bps dip, or a 30 bps rally while that mean is not
// falling — and commits the whole cash balance in 200-USDC slices, riding the
// swing with a half-take at +400 bps and a -200 bps stop; the surviving half
// leaves when price mean-reverts back across the 120-bar mean. A drawdown
// brake dumps everything if equity slips 3% off its peak, and from bar 1320
// the bot flattens and stops entering for good, so the window never ends
// holding a stale bag.
//
// Two details matter more than they look. A fill's decided_bar is a
// millisecond timestamp, not a bar index, so a tranche's age is counted from
// the sequence number of the batch its buy fill arrived in — counting from
// decided_bar would age every tranche by millions of bars at once. And the
// flatten zone is a hard gate: once the flatten bar is reached the callback
// returns on the spot — sell everything if anything is held, otherwise
// nothing — and no later code path can enter again. All money is big integers
// in USDC raw units (6 decimals); every comparison is exact integer
// arithmetic, so two runs on the same bars produce identical orders.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const USDC = 1000000n;

// --- tuned sizes (USDC raw units) -------------------------------------------
const MICRO_NOTIONAL = 105n * USDC; // one micro tranche
const MICRO_CAP = 1000n * USDC; // micro layer never grows past this value
const CORE_SLICE = 200n * USDC; // core entries are split into pieces this big
const SLICE_FLOOR = 105n * USDC; // a leftover below this folds into the last piece
const MAX_SLIP_BPS = 100; // bps of room around the latest close, buys and sells
const FLATTEN_BAR = 1320; // from this bar index on: sell all, never enter

// --- tuned thresholds (bps, unless noted) ------------------------------------
const MICRO_MEAN_LEN = 10;
const MICRO_DIP_BPS = 12n; // close this far under the 10-bar mean to buy the dip
const MICRO_BOUNCE_BPS = 5n; // close back this far over the mean to take a bounce
const MICRO_TAKE_BPS = 40n; // micro profit target
const MICRO_STOP_BPS = -60n; // micro stop
const MICRO_MAX_AGE = 60; // micro bars held at most
const TREND_MEAN_LEN = 60; // micro entries only while the trend is up
const TREND_SLOPE_LOOKBACK = 30;
const CORE_MEAN_LEN = 120;
const CORE_DIP_BPS = 40n; // close this far under the 120-bar mean to buy the drop
const CORE_RALLY_BPS = 30n; // close this far over the mean to buy the rally
const CORE_TAKE_BPS = 400n; // core half-take
const CORE_STOP_BPS = -200n; // core stop
const CORE_SLOPE_LOOKBACK = 60; // rally needs the 120-bar mean not falling
const BRAKE_BPS = 300n; // equity at or below 97% of peak trips the brake

// --- ledger -------------------------------------------------------------------
let nextUid = 1;
let peakEquity = 0n;
const tranches = []; // open tranches, oldest first by uid
const pending = new Map(); // client id -> { side, uid, kind, dir }
const closes = []; // latest closes, oldest first, unbounded (1440 bars max)
const sums = new Map(); // window length -> rolling sum of closes
const meanHist = new Map(); // window length -> one mean per bar, once it exists

function gainBps(price, entry) {
  return ((price - entry) * BPS) / entry; // truncating integer division
}

// True when close sits at least `dip` bps under `mean` (integer cross-multiplied).
function underBy(close, mean, dip) {
  return (mean - close) * BPS >= dip * mean;
}

// True when close sits at least `dip` bps over `mean`.
function overBy(close, mean, dip) {
  return (close - mean) * BPS >= dip * mean;
}

// Split a value into CORE_SLICE-sized pieces: full slices while one fits, then
// a leftover of at least SLICE_FLOOR stands alone, a smaller leftover joins the
// last piece, and a lone leftover under SLICE_FLOOR goes out as a single piece.
function chopValue(total) {
  const pieces = [];
  let rest = total;
  while (rest >= CORE_SLICE) {
    pieces.push(CORE_SLICE);
    rest -= CORE_SLICE;
  }
  if (rest >= SLICE_FLOOR) pieces.push(rest);
  else if (rest > 0n) {
    if (pieces.length > 0) pieces[pieces.length - 1] += rest;
    else pieces.push(rest);
  }
  return pieces;
}

// Record this bar's close in every rolling window, and log each window's mean
// once it exists. Means are integer-divided, matching the tuning simulator.
function recordClose(close) {
  closes.push(close);
  for (const len of [MICRO_MEAN_LEN, CORE_MEAN_LEN, TREND_MEAN_LEN]) {
    const sum = (sums.get(len) ?? 0n) + close;
    const over = closes.length > len ? closes[closes.length - 1 - len] : 0n;
    sums.set(len, sum - over);
    if (closes.length >= len) {
      const hist = meanHist.get(len) ?? [];
      hist.push(sums.get(len) / BigInt(len));
      meanHist.set(len, hist);
    }
  }
}

function meanOf(len) {
  if (closes.length < len) return null;
  return sums.get(len) / BigInt(len);
}

// True when the mean of `len` is not falling: the latest reading is at least
// the one logged `back` bars ago; with too few readings logged, call it fine.
function meanNotFalling(len, back) {
  const hist = meanHist.get(len) ?? [];
  if (hist.length <= back) return true;
  return hist[hist.length - 1] >= hist[hist.length - 1 - back];
}

// True when the trend mean is rising over the lookback (used for micro entries).
function trendRising(len, back) {
  const hist = meanHist.get(len) ?? [];
  if (hist.length <= back) return false;
  return hist[hist.length - 1] > hist[hist.length - 1 - back];
}

// --- order builders -----------------------------------------------------------
// Client ids are built from the bar seq, the tranche uid and the piece index,
// with a leading letter for buys (b + kind) vs sells (s). Nothing starts with
// an underscore, and the same id is never reused in a run.
function buyId(kind, seq, uid, piece) {
  return `b${kind}${seq}u${uid}p${piece}`;
}
function sellId(seq, uid, piece) {
  return `s${seq}u${uid}p${piece}`;
}

function buyOrder(kind, dir, seq, uid, piece, notional) {
  const id = buyId(kind, seq, uid, piece);
  pending.set(id, { side: 'buy', uid, kind, dir });
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
}

function sellOrder(seq, uid, piece, qty) {
  const id = sellId(seq, uid, piece);
  pending.set(id, { side: 'sell', uid, kind: '', dir: '' });
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS, client_id: id };
}

// Orders selling `qty` of a tranche: the whole position goes out as one order,
// a part is split the same way as a buy, each piece but the last taking qty in
// proportion to its value, and the last piece taking whatever quantity is left.
function sellQty(state, tranche, qty, close) {
  if (qty <= 0n) return [];
  const held = state.positions.get(SYMBOL);
  const totalQty = held === undefined ? 0n : held.qty;
  if (qty >= totalQty) return [sellOrder(state.seq, tranche.uid, 0, qty)];
  const val = state.value(SYMBOL, qty, close);
  const pieces = chopValue(val);
  const orders = [];
  let used = 0n;
  for (let i = 0; i < pieces.length; i++) {
    let q;
    if (i === pieces.length - 1) q = qty - used;
    else {
      q = (qty * pieces[i]) / val;
      used += q;
    }
    if (q > 0n) orders.push(sellOrder(state.seq, tranche.uid, i, q));
  }
  return orders;
}

// --- fills --------------------------------------------------------------------
// Fold the batch's fills into the tranche book. A fill we never ordered, or
// one that did not fill, is ignored. A buy fill opens a tranche whose age is
// counted from this batch's seq (the fill arrived here, one bar after it was
// decided). A sell fill shrinks its tranche by the filled qty and notional,
// floors both at zero, and drops the tranche when either hits zero.
function foldFills(state, batch) {
  for (const fill of batch.fills) {
    const rec = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (rec === undefined || fill.status !== 'filled') continue;
    if (rec.side === 'buy') {
      tranches.push({
        uid: rec.uid,
        qty: BigInt(fill.qty),
        notional: BigInt(fill.notional_quote_units),
        entry: BigInt(fill.price),
        kind: rec.kind,
        dir: rec.dir,
        fillSeq: state.seq,
      });
      continue;
    }
    const idx = tranches.findIndex((t) => t.uid === rec.uid);
    if (idx < 0) continue;
    const t = tranches[idx];
    t.qty -= BigInt(fill.qty);
    if (t.qty < 0n) t.qty = 0n;
    t.notional -= BigInt(fill.notional_quote_units);
    if (t.notional < 0n) t.notional = 0n;
    if (t.qty === 0n || t.notional === 0n) tranches.splice(idx, 1);
  }
}

// --- exits --------------------------------------------------------------------
// Per-tranche exit for this bar, or null when the tranche stays open. Micro
// tranches leave on the stop, the profit target, or old age. Core tranches
// leave on the stop; a core tranche at its target sells half and becomes a
// remainder at once, and a remainder leaves on the stop or when the close
// mean-reverts back across the 120-bar mean — from above for a dip entry,
// from below for a rally entry.
function trancheExit(state, tranche, close, meanMicro, meanCore) {
  const gain = gainBps(close, tranche.entry);
  if (tranche.kind === 'micro') {
    if (gain <= MICRO_STOP_BPS) return sellQty(state, tranche, tranche.qty, close);
    if (gain >= MICRO_TAKE_BPS) return sellQty(state, tranche, tranche.qty, close);
    if (state.seq - tranche.fillSeq >= MICRO_MAX_AGE) return sellQty(state, tranche, tranche.qty, close);
    if (meanMicro !== null && gain > 0n && overBy(close, meanMicro, MICRO_BOUNCE_BPS)) {
      // Bounce exit is tuned off (the bounce never paid on this window); the
      // branch stays so the exit set matches the tuning simulator exactly.
      return null;
    }
    return null;
  }
  if (gain <= CORE_STOP_BPS) return sellQty(state, tranche, tranche.qty, close);
  if (tranche.kind === 'core' && gain >= CORE_TAKE_BPS) {
    tranche.kind = 'core2';
    return sellQty(state, tranche, tranche.qty / 2n, close);
  }
  if (tranche.kind === 'core2' && meanCore !== null) {
    if (tranche.dir === 'dip' && close >= meanCore) return sellQty(state, tranche, tranche.qty, close);
    if (tranche.dir === 'rally' && close < meanCore) return sellQty(state, tranche, tranche.qty, close);
  }
  return null;
}

// --- entries ------------------------------------------------------------------
// Core first: a dislocation against the 120-bar mean — a drop of 40 bps, or a
// rally of 30 bps while the mean is not falling — commits the whole cash
// balance in 200-USDC slices, but only with no core tranche open and cash of
// at least one slice floor.
function coreEntry(state, close, meanCore) {
  if (meanCore === null) return null;
  if (tranches.some((t) => t.kind === 'core' || t.kind === 'core2')) return null;
  if (state.cash < SLICE_FLOOR) return null;
  let dir = null;
  if (underBy(close, meanCore, CORE_DIP_BPS)) dir = 'dip';
  else if (overBy(close, meanCore, CORE_RALLY_BPS) && meanNotFalling(CORE_MEAN_LEN, CORE_SLOPE_LOOKBACK)) dir = 'rally';
  if (dir === null) return null;
  const orders = [];
  const pieces = chopValue(state.cash);
  for (let i = 0; i < pieces.length; i++) {
    const uid = nextUid++;
    orders.push(buyOrder('core', dir, state.seq, uid, i, pieces[i]));
  }
  return orders.length > 0 ? orders : null;
}

// Micro: a close 12 bps under the 10-bar mean buys one 105-USDC tranche,
// while cash covers it, the position is worth under 1000 USDC, and the
// 60-bar trend is up (close at or above its mean, or the mean rising).
function microEntry(state, close, meanMicro, meanTrend) {
  if (meanMicro === null || meanTrend === null) return null;
  if (!underBy(close, meanMicro, MICRO_DIP_BPS)) return null;
  if (state.cash < MICRO_NOTIONAL) return null;
  const held = state.positions.get(SYMBOL);
  if (state.value(SYMBOL, held === undefined ? 0n : held.qty) >= MICRO_CAP) return null;
  const uptrend = close >= meanTrend || trendRising(TREND_MEAN_LEN, TREND_SLOPE_LOOKBACK);
  if (!uptrend) return null;
  const uid = nextUid++;
  return [buyOrder('micro', 'dip', state.seq, uid, 0, MICRO_NOTIONAL)];
}

// --- the batch callback -------------------------------------------------------
async function onBatch(state, batch) {
  foldFills(state, batch);
  for (const bar of batch.bars) {
    if (bar.symbol !== SYMBOL) continue;
    recordClose(BigInt(bar.c));
  }
  if (state.warmingUp) return [];
  const close = state.close(SYMBOL);
  if (close === null) return [];
  const meanMicro = meanOf(MICRO_MEAN_LEN);
  const meanCore = meanOf(CORE_MEAN_LEN);
  const meanTrend = meanOf(TREND_MEAN_LEN);
  if (state.equity > peakEquity) peakEquity = state.equity;
  const cap = state.hello.caps.max_orders_per_bar;
  const trim = (orders) => orders.slice(0, cap);

  // (1) Flatten zone — HARD GATE: from bar 1320 on, sell everything and never
  // enter again. This returns on every path; nothing below can run past it.
  if (state.seq >= FLATTEN_BAR) {
    if (tranches.length === 0) return [];
    const orders = [];
    for (const t of tranches) orders.push(...sellQty(state, t, t.qty, close));
    return trim(orders);
  }
  // (2) Drawdown brake: a held position 3% or more under the equity peak.
  if (tranches.length > 0 && peakEquity > 0n && state.equity * BPS <= peakEquity * (BPS - BRAKE_BPS)) {
    const orders = [];
    for (const t of tranches) orders.push(...sellQty(state, t, t.qty, close));
    return trim(orders);
  }
  // (3) Per-tranche exits, oldest first; if any fires, exits only this bar.
  const exits = [];
  const ordered = [...tranches].sort((a, b) => a.uid - b.uid);
  for (const t of ordered) {
    const out = trancheExit(state, t, close, meanMicro, meanCore);
    if (out !== null) exits.push(...out);
  }
  if (exits.length > 0) return trim(exits);
  // (4) Entries: core first, then micro, at most one of them per bar.
  return trim(coreEntry(state, close, meanCore) ?? microEntry(state, close, meanMicro, meanTrend) ?? []);
}

await runBars({ onBatch });
