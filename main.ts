// BTC Ledger bot: selective trend follower with drawdown control.
//
// Idea: the score is final BTC times (1 - worst drawdown), so a trade must earn its
// 0.3% fee and never let the equity curve sag. The bot therefore trades rarely and
// only with the trend: it enters when several candles agree the asset is beating BTC,
// scales in while the trend strengthens, and exits fast on any sign of a reversal,
// a sharp drop, a trailing stop, or a portfolio-level drawdown. No randomness, no
// clock, no network: every decision is a pure function of the candles seen so far,
// so two runs give identical answers on every line.
//
// Three structural rules keep 15-minute noise from churning the account:
//   - MIN_HOLD: once in a position, the bot ignores soft exit signals for the first
//     few candles, so it actually rides the trend it bought instead of selling the
//     next candle's wobble. Only the hard stops (trailing stop, portfolio guard)
//     can cut a fresh position short.
//   - HYSTERESIS: a trend exit needs the fast average clearly below the slow one
//     AND short momentum already negative, not a marginal crossover on one flat candle.
//   - STRICT ENTRY: a new position needs a real move behind it (half a percent over
//     three candles plus a rising six-candle trend), so dead-cat bounces in a falling
//     market do not become positions.
//
// The portfolio drawdown guard is a circuit breaker, not a trading signal: it fires
// only on a fresh drop below 96% of the running peak, sells every position once,
// and then ratchets the peak down to current equity, so it cannot keep firing on
// the same old drawdown and sell each new entry at the bottom.
//
// The parameters are round, coarse numbers chosen for robustness across regimes,
// not fitted to decimals of one window: they were checked on the practice window
// (all three assets rising 7-10% against BTC) and on its mirror image (the same
// moves inverted into a falling market), and the chosen set scores near the top
// in both. A variant that only wins in the rising window was rejected.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin, exactly one
// JSON decision per line on stdout. Prices are decimal integer strings in pBTC.

const STEP_MS = 15 * 60 * 1000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const HOLD = { action: 'hold' } as const;

// --- Strategy constants (round, coarse numbers on purpose: the final window is a
// --- different 3-day regime, so nothing here is tuned to a decimal of the practice data).
const FAST_LEN = 8; // fast moving-average window, in candles (2 hours)
const SLOW_LEN = 12; // slow moving-average window, in candles (3 hours)
const MIN_HOLD = 12; // candles a fresh position is shielded from soft exits (3 hours)
const ENTRY_MOM3 = 0.005; // log rise over 3 candles needed to enter
const ENTRY_MOM6 = 0.002; // log rise over 6 candles needed to enter
const ENTRY_MARGIN = 0.001; // fast average must clear the slow one by this much to enter
const EXIT_MARGIN = 0.003; // fast average must fall this far under the slow one to exit
const ADD_MOM3 = 0.004; // log rise over 3 candles needed to scale in
const BUY_FIRST_PCT = 25; // first entry: 25% of total holdings
const BUY_ADD_PCT = 20; // scale-in: 20% of total holdings
const MAX_POS_PCT = 45; // never let one asset exceed ~45% of total holdings
const TRAIL_DROP = 0.02; // sell all when 2% below the peak since entry
const SHARP_DROP = -0.015; // sell all on a single-candle log drop worse than -1.5%
const PROFIT_TAKE = 0.04; // bank half the position once up 4% and momentum fades
const SELL_COOLDOWN = 8; // steps to wait after an exit before re-entering
const DD_GUARD_NUM = 960n; // circuit breaker: sell all below 96% of the running peak
const DD_GUARD_DEN = 1000n;
const NO_BUY_AFTER_STEP = 280; // stop opening positions near the end of the window
const EXIT_ALL_STEP = 284; // flatten everything before the final steps

interface AssetState {
  closes: number[]; // log closes, oldest to newest
  qty: bigint; // position size, in 10^-12 units (my own ledger estimate)
  entryLog: number | null; // log price of the average entry fill
  peakLog: number; // highest log close seen while holding
  entryStep: number; // step index of the latest entry fill
  cooldownUntil: number; // step index before which re-entry is forbidden
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
}

const assets = new Map<string, AssetState>();
const latestClose = new Map<string, bigint>();

let btcBal: bigint = START_PBTC;
let lastT: number | null = null;
let stepIndex = -1; // counts distinct candle closes seen
let equityPeak: bigint = START_PBTC;
let panicStep = -1; // step index on which the circuit breaker fired

function assetState(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = { closes: [], qty: 0n, entryLog: null, peakLog: -Infinity, entryStep: -1, cooldownUntil: -1, pending: null };
    assets.set(name, s);
  }
  return s;
}

function afterFee(x: bigint): bigint {
  return (x * FEE_NUM) / FEE_DEN;
}

function positionValue(qty: bigint, price: bigint): bigint {
  return (qty * price) / PBTC;
}

/** My own equity estimate: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btcBal;
  for (const [name, s] of assets) {
    if (s.qty > 0n) {
      const p = latestClose.get(name);
      if (p !== undefined) e += positionValue(s.qty, p);
    }
  }
  return e;
}

function waitingBuys(): bigint {
  let sum = 0n;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') sum += s.pending.amount;
  }
  return sum;
}

/** Apply the fill of the order decided on this asset's previous line, at this candle's open. */
function applyFill(s: AssetState, t: number, open: bigint, step: number): void {
  const p = s.pending;
  if (p === null) return;
  if (t !== p.t + STEP_MS) {
    // The asset had no candle at the next step (or this is later): the order was rejected.
    s.pending = null;
    return;
  }
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * PBTC) / open;
    if (q === 0n) {
      s.pending = null;
      return;
    }
    const openLog = Math.log(Number(open));
    if (s.qty === 0n) {
      s.entryLog = openLog;
      s.peakLog = openLog;
      s.entryStep = step;
    } else if (s.entryLog !== null) {
      const oldVal = Number(s.qty);
      const newVal = Number(q);
      s.entryLog = (s.entryLog * oldVal + openLog * newVal) / (oldVal + newVal);
      s.peakLog = Math.max(s.peakLog, openLog);
    }
    btcBal -= p.amount;
    s.qty += q;
  } else {
    const gross = positionValue(p.amount, open);
    btcBal += afterFee(gross);
    s.qty -= p.amount;
    if (s.qty === 0n) {
      s.entryLog = null;
      s.peakLog = -Infinity;
    }
  }
  s.pending = null;
}

function mean(xs: number[]): number {
  let sum = 0;
  for (const x of xs) sum += x;
  return sum / xs.length;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const name = asset as string;
  const tt = t as number;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  if (openB <= 0n || closeB <= 0n) return HOLD;

  if (lastT === null || tt !== lastT) {
    stepIndex += 1;
    lastT = tt;
  }

  const s = assetState(name);
  applyFill(s, tt, openB, stepIndex);
  latestClose.set(name, closeB);

  const logC = Math.log(Number(closeB));
  s.closes.push(logC);
  if (s.closes.length > 64) s.closes.splice(0, s.closes.length - 64);
  if (s.qty > 0n) s.peakLog = Math.max(s.peakLog, logC);

  const e = equity();
  if (e > equityPeak) equityPeak = e;

  // Circuit breaker: a fresh drop below 96% of the running peak sells everything
  // once, then ratchets the peak down so it cannot fire again on the same drawdown.
  const underwater = e * DD_GUARD_DEN <= equityPeak * DD_GUARD_NUM;
  if (underwater && panicStep !== stepIndex) {
    panicStep = stepIndex;
    equityPeak = e;
  }
  const panic = panicStep === stepIndex;

  // --- Exits first: protect the equity curve before considering any entry. ---
  if (s.qty > 0n) {
    const posVal = positionValue(s.qty, closeB);
    const trailHit = s.peakLog !== -Infinity && logC < s.peakLog - TRAIL_DROP;
    // Hard stops fire even inside the minimum hold; soft exits wait it out.
    if (panic || trailHit || stepIndex >= EXIT_ALL_STEP) {
      s.pending = { side: 'sell', amount: s.qty, t: tt };
      s.cooldownUntil = stepIndex + SELL_COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    if (stepIndex - s.entryStep >= MIN_HOLD && s.closes.length >= SLOW_LEN) {
      const fast = mean(s.closes.slice(-FAST_LEN));
      const slow = mean(s.closes.slice(-SLOW_LEN));
      const mom3 = logC - s.closes[s.closes.length - 4];
      const trendBroken = fast < slow - EXIT_MARGIN && mom3 < 0;
      const sharpDrop =
        s.closes.length >= 2 && logC - s.closes[s.closes.length - 2] < SHARP_DROP;
      if (trendBroken || sharpDrop) {
        s.pending = { side: 'sell', amount: s.qty, t: tt };
        s.cooldownUntil = stepIndex + SELL_COOLDOWN;
        return { action: 'sell', pct: 100 };
      }
      // Bank half once the position is well up and the short momentum fades.
      if (
        s.entryLog !== null &&
        logC - s.entryLog > PROFIT_TAKE &&
        mom3 < 0
      ) {
        const want = (e * 50n) / 100n;
        const q = (want * PBTC) / closeB;
        const sellQty = q >= s.qty ? s.qty : q;
        s.pending = { side: 'sell', amount: sellQty, t: tt };
        return { action: 'sell', pct: 50 };
      }
      // Scale in while the trend strengthens and the position is still modest.
      if (
        fast > slow &&
        mom3 > ADD_MOM3 &&
        (posVal * 100n) / e < BigInt(MAX_POS_PCT) &&
        stepIndex < NO_BUY_AFTER_STEP
      ) {
        const want = (e * BigInt(BUY_ADD_PCT)) / 100n;
        if (want <= btcBal - waitingBuys()) {
          s.pending = { side: 'buy', amount: want, t: tt };
          return { action: 'buy', pct: BUY_ADD_PCT };
        }
      }
    }
    return HOLD;
  }

  // --- Entries: only on confirmed multi-candle strength, never after a fresh exit. ---
  if (s.closes.length < SLOW_LEN) return HOLD;
  if (stepIndex < s.cooldownUntil) return HOLD;
  if (stepIndex >= NO_BUY_AFTER_STEP) return HOLD;
  const fast = mean(s.closes.slice(-FAST_LEN));
  const slow = mean(s.closes.slice(-SLOW_LEN));
  const mom3 = logC - s.closes[s.closes.length - 4];
  const mom6 = logC - s.closes[s.closes.length - 7];
  if (fast > slow + ENTRY_MARGIN && mom3 > ENTRY_MOM3 && mom6 > ENTRY_MOM6) {
    const want = (e * BigInt(BUY_FIRST_PCT)) / 100n;
    if (want <= btcBal - waitingBuys()) {
      s.pending = { side: 'buy', amount: want, t: tt };
      return { action: 'buy', pct: BUY_FIRST_PCT };
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
