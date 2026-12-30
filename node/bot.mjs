// Rally Fade Crypto Desk: short-biased crypto bot for predicted.gg,
// built for make.fun's predicted-crypto-week-02 (spot or perps allowed;
// this desk trades perpetuals so it can stay net short). Runs outside the
// make.fun sandbox on the entrant's own machine. Every race order is
// tagged client_order_id "mf1.<commit8>.<n>".
//
// Strategy (owner-approved: fade rallies, leverage allowed, paper money
// only, high reward-to-risk — do not bank small gains early): the race is
// scored by MPPM(gamma=10) over eight UTC daily splits, top 50 of ~1,036
// entrants paid, and paid places must beat the cash par floor, so a flat
// book cannot place. The bot holds a net-short basket (BTC/ETH/SOL/HYPE
// perpetuals, ~4.9x gross notional at base weights, hard-capped at 4.9x
// when volume sizing presses every leg at once — the venue rejects
// perpetual notional above 5x equity (leverage_cap, measured live), so
// the target book is sized just under that ceiling instead of asking
// for leverage the venue will refuse mid-rebalance), sizes
// each leg by the last 6h move (back off into a dump, flip small long
// only after a capitulation move) — but a short is only OPENED or
// ADDED once the rally signal has actually ended, never halfway up:
// the previous version pressed shorts into volume blow-offs and a
// plain rebound ran the book through its -5% daily stop. A leg may
// add short only on confirmation — RSI14 rolled over from >=70 and
// price lost the hourly MA7, or a volume climax printed a long upper
// wick and price lost MA7 — or once price breaks the hourly MA25
// (trend turned, press with the move). Unconfirmed legs (mid-rally,
// high consolidation, missing data) hold what they have and add
// nothing; a volume breakout holding above the prior high with RSI
// still rising cuts the leg to 0.35x instead of fading strength.
// Volume sizing (the desk's 90-day study: >=1.5x the 20h mean hourly
// volume carries 1.5x weight, quiet tape 0.7x) still applies, but
// only after confirmation — volume sizes a confirmed bet, it no
// longer talks the desk into shorting strength. It brackets
// every UTC day 3:1: lock the day at +15%, stop it at -5%, and only
// trail once a day has been up +10% and gives back to +5%. A hard equity
// floor flattens everything. At ~4.9x gross a ~1% adverse basket move
// is a ~4.9% equity day, so the -5% daily stop is the real risk control and
// will flatten the book on ordinary rallies; that is the owner's chosen
// trade-off for convexity into a dump.
//
// Prices come from Hyperliquid's public API (no key); predicted.gg
// itself sends no market quotes. Orders go to https://api.predicted.gg.
//
// Env: CT_API_KEY (required for trade/flatten/status), RACE_COMMIT8
// (required to trade), BOT_STATE (state file path), GROSS_CAP, DAY_TAKE,
// DAY_STOP. Keys are read from the environment only, never committed.
//
// Usage: node bot.mjs plan|trade|flatten|status

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY ?? '';
const COMMIT8 = process.env.RACE_COMMIT8 ?? '';
const STATE_PATH = process.env.BOT_STATE ?? new URL('../bot-state.json', import.meta.url).pathname;
const GROSS_CAP = Math.min(4.9, Number(process.env.GROSS_CAP ?? 4.9));
const DAY_TAKE = Number(process.env.DAY_TAKE ?? 0.15);
const DAY_STOP = Number(process.env.DAY_STOP ?? -0.05);
const TRAIL_PEAK = Number(process.env.TRAIL_PEAK ?? 0.10);
const TRAIL_LOCK = Number(process.env.TRAIL_LOCK ?? 0.05);
const EQUITY_FLOOR = 78000;
// Venue caps one opening order at 25% of equity (its equity read can
// lag ours, so stay well under); every order — opens, trims and closes
// alike — is chunked to at most 20% of equity, env can only lower it.
const ORDER_CAP_FRAC = Math.min(0.20, Number(process.env.ORDER_CAP_FRAC ?? 0.20));

// Base short weight per coin, as a fraction of equity (notional).
// Scaled to ~4.9x gross at base weights (1.28+1.51+1.05+1.05 = 4.89),
// just under the venue's measured 5x perpetual-notional ceiling;
// volume/rally multipliers press legs up but the 4.9x gross cap scales
// the whole basket back proportionally, quiet tape (0.7x) pulls the
// book to ~3.4x. Target gross therefore never exceeds ~4.9x, so a
// rebalance never dies on a leverage_cap refusal.
const BASKET = [
  { coin: 'BTC', weight: 1.28, qtyDecimals: 5 },
  { coin: 'ETH', weight: 1.51, qtyDecimals: 4 },
  { coin: 'SOL', weight: 1.05, qtyDecimals: 2 },
  { coin: 'HYPE', weight: 1.05, qtyDecimals: 2 },
];
const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;

function loadState() {
  if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  return { counter: 0, day: null, dayAnchor: null, dayPeak: null, haltedDay: null };
}
function saveState(s) { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}

// Hyperliquid's public info endpoint is the price source; it rate-limits
// bursts, so a failed read retries twice with a short pause before the
// tick gives up. Order placement never retries — a duplicated order is
// worse than a missed rebalance.
async function hl(body, attempt = 0) {
  try {
    const res = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (attempt >= 2) throw err;
    await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
    return hl(body, attempt + 1);
  }
}

const pct = (frac) => `${(frac * 100).toFixed(2)}%`;

// One-line leg summary shared by plan and trade logging.
function describeLeg(leg) {
  const fundingNote = leg.funding === undefined ? '' : ` funding=${(leg.funding * 100).toFixed(4)}%/h`;
  const volNote = leg.volRatio === undefined
    ? ' volRatio=n/a'
    : ` volRatio=${leg.volRatio.toFixed(2)} rsi=${leg.rsi?.toFixed(0) ?? 'n/a'} volMult=${leg.volMult.toFixed(2)}`;
  const sigNote = leg.signal === undefined
    ? ''
    : ` signal=${leg.signal} ma7=${leg.ma7?.toFixed(2) ?? 'n/a'} ma25=${leg.ma25?.toFixed(2) ?? 'n/a'} heldWeight=${(leg.heldWeight ?? 0).toFixed(3)}`;
  return `${leg.coin} mid=${leg.mid} ret6=${pct(leg.ret6)} ret24=${pct(leg.ret24)}${fundingNote}${volNote}${sigNote} targetWeight=${leg.weight.toFixed(3)}`;
}

// 6h and 24h returns from hourly candles, plus the live mid and the
// signal inputs: volume ratio (last completed hour's volume over the
// prior 20h mean), RSI14 now / one bar ago / max of the last three
// bars, hourly MA7 and MA25, the last completed candle's upper-wick
// share, and the prior 24h high. Signal fields are best-effort: when
// the candle history is too short they come back undefined and the
// leg is treated as unconfirmed (hold, add nothing) instead of
// blocking the tick.
async function market(coin) {
  const now = Date.now();
  const [candles, mids] = await Promise.all([
    hl({ type: 'candleSnapshot', req: { coin, interval: '1h', startTime: now - 60 * 3600e3, endTime: now } }),
    hl({ type: 'allMids' }),
  ]);
  const closes = candles.map((c) => Number(c.c)).filter((n) => n > 0);
  const mid = Number(mids[coin]);
  const ret = (bars) => (closes.length > bars ? mid / closes[closes.length - 1 - bars] - 1 : 0);
  const done = candles.filter((c) => Number(c.T) <= now && Number(c.v) >= 0);
  let volRatio;
  if (done.length >= 21) {
    const vols = done.map((c) => Number(c.v));
    const prior20 = vols.slice(-21, -1);
    const mean20 = prior20.reduce((a, b) => a + b, 0) / prior20.length;
    if (mean20 > 0) volRatio = vols[vols.length - 1] / mean20;
  }
  const doneCloses = done.map((c) => Number(c.c)).filter((n) => n > 0);
  // Simple 14-change RSI ending `back` bars before the last close.
  const rsiAt = (back) => {
    const end = doneCloses.length - back;
    if (end < 15) return undefined;
    let gains = 0;
    let losses = 0;
    for (let i = end - 14; i < end; i += 1) {
      const d = doneCloses[i] - doneCloses[i - 1];
      if (d > 0) gains += d; else losses -= d;
    }
    return losses === 0 ? 100 : 100 - 100 / (1 + gains / losses);
  };
  const rsi = rsiAt(0);
  const rsiPrev = rsiAt(1);
  const rsiSeries = [rsiAt(2), rsiPrev, rsi].filter((n) => n !== undefined);
  const rsiMax3 = rsiSeries.length ? Math.max(...rsiSeries) : undefined;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const ma7 = doneCloses.length >= 7 ? mean(doneCloses.slice(-7)) : undefined;
  const ma25 = doneCloses.length >= 25 ? mean(doneCloses.slice(-25)) : undefined;
  let upperWick;
  let priorHigh;
  if (done.length >= 2) {
    const last = done[done.length - 1];
    const [o, h, l, c] = [Number(last.o), Number(last.h), Number(last.l), Number(last.c)];
    if (h > l) upperWick = (h - Math.max(o, c)) / (h - l);
    priorHigh = Math.max(...done.slice(-25, -1).map((k) => Number(k.h)));
  }
  return { mid, ret6: ret(6), ret24: ret(24), volRatio, rsi, rsiPrev, rsiMax3, ma7, ma25, upperWick, priorHigh };
}

// Volume sizing score from the desk's 90-day study: confirmed volume
// (>=1.5x) earns 1.5x weight, quiet tape 0.7x. It is applied ONLY to
// a leg whose short signal has already confirmed (below) — the old
// blow-off press (volume >=2.5 with RSI >=70 pressed 1.25x harder)
// is gone: that was shorting halfway up the move. Missing volume
// data is neutral (x1) but never confirms a signal on its own.
export function volumeMultiplier(volRatio) {
  if (volRatio === undefined || !Number.isFinite(volRatio)) return 1;
  return volRatio >= 1.5 ? 1.5 : 0.7;
}

// Has the rally actually ended? Shorts open/add only on confirmation:
//  - 'confirmed': RSI14 peaked >=70 within the last 3 hourly bars,
//    is now falling and back under 70, and price lost MA7; or a
//    volume climax (ratio >=1.5) printed a long upper wick (>=40% of
//    the candle range) and price lost MA7.
//  - 'weak': price below MA25 — trend turned down, press with it at
//    full weight even without a fresh overbought rollover.
//  - 'breakout': volume >=2.5x, price holding at/above the prior 24h
//    high, RSI >=70 and not falling — strength, cut the short.
//  - 'unconfirmed': everything else, including missing data — hold
//    the existing leg, add nothing. No halfway-up entries.
export function signalState(m) {
  const { mid, volRatio, rsi, rsiPrev, rsiMax3, ma7, ma25, upperWick, priorHigh } = m;
  if (rsi === undefined || ma7 === undefined || ma25 === undefined) return 'unconfirmed';
  if (volRatio !== undefined && volRatio >= 2.5 && priorHigh !== undefined
    && mid >= priorHigh && rsi >= 70 && (rsiPrev === undefined || rsi >= rsiPrev)) {
    return 'breakout';
  }
  const lostMa7 = mid < ma7;
  const rsiRollover = rsiMax3 !== undefined && rsiMax3 >= 70
    && rsiPrev !== undefined && rsi < rsiPrev && rsi < 70;
  const climaxWick = volRatio !== undefined && volRatio >= 1.5
    && upperWick !== undefined && upperWick >= 0.4;
  if (lostMa7 && (rsiRollover || climaxWick)) return 'confirmed';
  if (mid < ma25) return 'weak';
  return 'unconfirmed';
}

// Signed target weight: negative is short. Fade strength, respect dumps.
// Two guards learned from the week-01 perps desk: funding is charged
// hourly, so when it is deeply negative shorts pay to hold the position
// and the leg is trimmed instead of bleeding for the view; and a coin in
// a strong 24h uptrend (ret24 > +8%) is momentum, not a rally to fade,
// so its short is halved rather than pressed.
export function targetWeight(base, ret6, ret24 = 0, fundingHourly = 0) {
  let w;
  if (ret6 <= -0.05) w = base * 0.35; // capitulation: small long bounce
  else if (ret6 <= -0.03) w = -base * 0.35; // falling knife: mostly stand aside
  else if (ret6 >= 0.015) w = -base * 1.25; // rally to fade: press the short
  else w = -base;
  if (w < 0 && ret24 > 0.08) w *= 0.5; // strong uptrend: do not fight momentum
  if (w < 0 && fundingHourly < -0.0002) w *= 0.6; // shorts paying >~0.02%/h
  if (w < 0 && fundingHourly > 0.0002) w *= 1.1; // shorts being paid to wait
  return w;
}

async function fundingRates() {
  try {
    const rows = await hl({ type: 'predictedFundings' });
    const out = new Map();
    for (const [coin, venues] of rows) {
      const hlVenue = venues.find(([venue]) => venue === 'HlPerp');
      if (hlVenue) out.set(coin, Number(hlVenue[1].fundingRate));
    }
    return out;
  } catch {
    return new Map(); // funding is a trim signal only; never block trading
  }
}

async function plan() {
  const rows = [];
  let gross = 0;
  const funding = await fundingRates();
  // Held weights cap unconfirmed legs at what is already on: signal
  // gating needs the current book. Without a key (offline plan) held
  // is 0, so unconfirmed legs correctly plan to open nothing.
  let equity = 0;
  let positions = new Map();
  if (KEY) {
    try { ({ equity, positions } = await accountAndPositions()); } catch { /* plan stays readable */ }
  }
  for (const leg of BASKET) {
    const m = await market(leg.coin);
    const hourlyFunding = funding.get(leg.coin) ?? 0;
    const signal = signalState(m);
    const heldWeight = equity > 0 ? ((positions.get(symbolOf(leg.coin)) ?? 0) * m.mid) / equity : 0;
    let volMult = 1;
    let w;
    if (m.ret6 <= -0.05) {
      // Capitulation bounce long keeps its own rule; it is not a
      // halfway-up short and the signal gate does not apply.
      w = targetWeight(leg.weight, m.ret6, m.ret24, hourlyFunding);
    } else if (signal === 'breakout') {
      w = -leg.weight * 0.35; // do not fade a volume breakout holding highs
    } else if (signal === 'confirmed' || signal === 'weak') {
      volMult = volumeMultiplier(m.volRatio);
      if (signal === 'weak') volMult = Math.max(volMult, 1); // trend turned: full weight
      w = targetWeight(leg.weight, m.ret6, m.ret24, hourlyFunding) * volMult;
    } else {
      // Unconfirmed: hold the existing short, add nothing. Target is
      // the held weight itself (0 when flat), never a fresh entry.
      w = Math.min(heldWeight, 0);
    }
    gross += Math.abs(w);
    rows.push({ ...leg, ...m, funding: hourlyFunding, volMult, signal, heldWeight, weight: w });
  }
  if (gross > GROSS_CAP) for (const r of rows) r.weight *= GROSS_CAP / gross;
  return rows;
}

async function accountAndPositions() {
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), Number(p.qty ?? 0)]));
  return { equity: Number(account.equity), cash: Number(account.cash), positions };
}

async function placeOrder(state, { symbol, side, qty }) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  saveState(state);
  const doc = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({
      client_order_id: clientOrderId, symbol, asset_class: 'crypto',
      side, qty: String(qty), type: 'market', time_in_force: 'gtc',
    }),
  });
  const o = doc.order ?? doc;
  console.log(`${side} ${qty} ${symbol} id=${clientOrderId} status=${o.status} filled=${o.filled_qty ?? '?'}`);
  return o;
}

// Largest chunk of a remaining delta that fits the venue's per-order
// cap, rounded down to the leg's quantity precision so a chunk can
// never overshoot the target by a rounding step.
function chunkQtyFor(deltaQty, leg, equity) {
  const capQty = (ORDER_CAP_FRAC * equity) / leg.mid;
  const raw = Math.min(Math.abs(deltaQty), capQty);
  const scale = 10 ** leg.qtyDecimals;
  return Math.floor(raw * scale) / scale;
}

// Send a signed delta in cap-sized chunks; returns nothing, throws on
// the first refused order so a tick never trades blind past a refusal.
async function sendChunked(state, leg, equity, deltaQty) {
  let remaining = deltaQty;
  while (Math.abs(remaining * leg.mid) > 0.02 * equity) {
    const chunkQty = chunkQtyFor(remaining, leg, equity);
    if (chunkQty <= 0) break;
    await placeOrder(state, {
      symbol: symbolOf(leg.coin), side: remaining > 0 ? 'buy' : 'sell',
      qty: chunkQty.toFixed(leg.qtyDecimals),
    });
    remaining -= Math.sign(remaining) * chunkQty;
  }
}

// Move one leg toward its target notional, chunked under the order cap.
// Crossing zero means the HELD position and the TARGET have opposite
// signs — an overweight leg trimming back toward a same-sign target is
// not a crossing. (The old sign(delta) test misread every overweight
// trim as a crossing, flattened the leg and reopened it, burning fees
// and tripping the venue size cap on the reopen.)
async function rebalanceLeg(state, leg, equity, heldQty) {
  const targetQty = (leg.weight * equity) / leg.mid;
  const delta = targetQty - heldQty;
  const heldNotional = Math.abs(heldQty * leg.mid);
  if (Math.abs(delta * leg.mid) < 0.08 * equity && heldNotional > 0) return; // drift band
  if (heldQty !== 0 && targetQty !== 0 && Math.sign(heldQty) !== Math.sign(targetQty)) {
    await sendChunked(state, leg, equity, -heldQty); // close first, chunked
    await sendChunked(state, leg, equity, targetQty);
    return;
  }
  await sendChunked(state, leg, equity, delta);
}

// Flatten every perp leg, chunked like any other order: at ~10x gross
// a single leg can be ~3x equity, far over the venue per-order cap.
async function flatten(state, positions) {
  const { equity } = await accountAndPositions();
  const mids = await hl({ type: 'allMids' });
  for (const [symbol, qty] of positions) {
    if (qty === 0 || !symbol.endsWith('-PERP.HYPERLIQUID')) continue;
    const base = BASKET.find((b) => symbolOf(b.coin) === symbol);
    const coin = symbol.split('-')[0];
    const leg = { coin, qtyDecimals: base?.qtyDecimals ?? 4, mid: Number(mids[coin]) };
    if (!(leg.mid > 0)) throw new Error(`no mid for ${coin}; cannot chunk flatten`);
    await sendChunked(state, leg, equity, -qty);
  }
}

// The daily 3:1 bracket, kept pure so the rule is testable on its own:
// lock a +15% day, stop a -5% day, and trail only after the day has
// been up +10% and slips back to +5% — small green days keep running.
function bracketDecision(dayRet, peakRet) {
  if (dayRet >= DAY_TAKE) return 'take';
  if (dayRet <= DAY_STOP) return 'stop';
  if (peakRet >= TRAIL_PEAK && dayRet <= TRAIL_LOCK) return 'trail';
  return null;
}

async function trade() {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be the submitted commit prefix');
  const state = loadState();
  const { equity, positions } = await accountAndPositions();
  const today = new Date().toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today; state.dayAnchor = equity; state.dayPeak = equity;
    if (state.haltedDay !== today) state.haltedDay = null;
  }
  state.dayPeak = Math.max(state.dayPeak ?? equity, equity);
  const dayRet = equity / state.dayAnchor - 1;
  const peakRet = state.dayPeak / state.dayAnchor - 1;
  console.log(`equity=${equity.toFixed(2)} day=${today} dayRet=${pct(dayRet)} peak=${pct(peakRet)}`);
  saveState(state);

  const bracketHit = bracketDecision(dayRet, peakRet);
  if (equity < EQUITY_FLOOR || bracketHit || state.haltedDay === today) {
    if (bracketHit || equity < EQUITY_FLOOR) state.haltedDay = today;
    saveState(state);
    console.log(equity < EQUITY_FLOOR ? 'equity floor: flatten and halt' : `daily bracket (${bracketHit}): flatten and halt for the UTC day`);
    await flatten(state, positions);
    return;
  }
  for (const leg of await plan()) {
    console.log(describeLeg(leg));
    await rebalanceLeg(state, leg, equity, positions.get(symbolOf(leg.coin)) ?? 0);
  }
  const after = await accountAndPositions();
  console.log(`after: equity=${after.equity.toFixed(2)} positions=${JSON.stringify([...after.positions])}`);
}

const mode = process.argv[2] ?? 'plan';
if (mode === 'plan') {
  for (const leg of await plan()) console.log(describeLeg(leg));
} else if (mode === 'status') {
  const { equity, cash, positions } = await accountAndPositions();
  console.log(`equity=${equity} cash=${cash} positions=${JSON.stringify([...positions])}`);
} else if (mode === 'flatten') {
  const state = loadState();
  const { positions } = await accountAndPositions();
  await flatten(state, positions);
} else if (mode === 'trade') {
  await trade();
} else {
  throw new Error(`unknown mode ${mode}`);
}
