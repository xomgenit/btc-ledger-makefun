# Strategy: selective trend following with drawdown control

## The problem

The score is `final BTC × (1 − worst drawdown)`. That makes this a
two-sided game: gains count only to the extent the equity curve never sags.
A bot that churns pays 0.3% per trade (0.6% a round trip) and a bot that rides
every dip pays for it twice — once in final BTC, once in the drawdown factor.
So the bot trades rarely, only with a confirmed trend, and exits fast when
the trend turns.

## What the bot sees

One 15-minute candle per line for ETH, SOL and RAY, each quoted in BTC
(pBTC per whole unit). No balance is ever sent: the bot keeps its own ledger
of BTC balance and positions, mirroring the replay rules exactly (fills at
the next candle's open, 0.3% fee, positions marked at the latest close), so
every sizing decision is made against its own estimate of total holdings.

All signals are computed from log closes. Prices are compared as BigInt
where the replay's arithmetic needs exactness; indicators use log prices,
which is precise enough at these magnitudes.

## Entries — only on confirmed strength

A position is opened only when **all three** hold for that asset:

- the 8-candle average of log closes is above the 12-candle average by at
  least 0.1% (the short trend is genuinely above the longer one, not
  touching it);
- the log price rose at least 0.5% over the last 3 candles;
- the log price rose at least 0.2% over the last 6 candles.

The first entry buys 25% of total holdings. While the trend strengthens
(8-average still above 12-average, 3-candle momentum above 0.4%) the bot
scales in by 20% of total holdings at a time, never letting one asset
exceed ~45% of total holdings. After any exit the asset is on cooldown for
8 steps (2 hours) so a whipsaw cannot be re-bought immediately.

The 0.5% entry bar is deliberate: 15-minute noise in these ratios is about
0.3–0.5% per candle, so a weaker bar would buy noise. Dead-cat bounces in a
falling market usually fail the 6-candle test.

## Exits — protect the curve first, then let winners run

Exits are checked before entries on every line. A position is sold in full
(100%) when any of these fires:

- **Trend break (soft exit):** the 8-candle average falls at least 0.3%
  below the 12-candle average **and** 3-candle momentum is already
  negative. Both conditions must hold — a marginal crossover on one flat
  candle is not an exit. Soft exits are ignored for the first 12 candles
  after entry, so a fresh position is not sold on the next candle's wobble.
- **Sharp drop:** a single candle falls more than 1.5% in log terms
  (roughly 3–5 standard deviations of 15-minute noise).
- **Trailing stop:** the price falls 2% below the highest close since entry.
- **Portfolio circuit breaker:** total holdings fall below 96% of their
  running peak. This sells every position once and then ratchets the peak
  down to current equity, so it cannot keep firing on the same old
  drawdown and sell each new entry at the bottom. It is a breaker, not a
  trading signal, and it almost never fires.
- **End of window:** no new buys after step 280; everything is flattened
  at step 284, so no order is left to die unfilled on the last steps and
  the final candles cannot gap the account.

One softer exit exists: once a position is up more than 4% and short
momentum turns negative, the bot banks half (sell 50%) and lets the rest run.

## Sizing and fees

Every buy is checked against the bot's own BTC balance minus buys already
waiting to fill, so the replay never rejects an order for insufficient
funds. Trades are sized in whole percents of total holdings (25% first
entry, 20% scale-ins, 50% partial profit, 100% exits), always within the
20–100% the protocol allows. With roughly 20 trades per 3-day window, total
fees are about 0.3% of holdings per trade leg — small against the moves the
bot is trying to catch, and the entry bar (0.5% over 3 candles) is set above
a round trip's cost.

## Generalization — the final window is unseen

The final window (11–14 Dec) is recorded after entries close, so no
parameter here is fitted to it. The parameters are round, coarse numbers,
and the design was checked two ways:

- **Practice window (1–4 Dec):** all three assets rose 7–10% against BTC.
  Local replay: score **1.0072 BTC**, final 1.0332 BTC, worst drawdown
  2.51%, 22 trades.
- **Mirror window:** the same candles with log prices reflected, turning
  the uptrend into a downtrend of the same shape. Local replay: score
  **0.9261 BTC**, final 0.9624 BTC, worst drawdown 3.78%, 12 trades.

A variant that only won in the rising window (slower exits, wider trailing
stop) scored 1.016 in practice but 0.87 in the mirror and was rejected.
The chosen set is near the top in both worlds.

For comparison, the kit's momentum baseline scores 0.6209 BTC on the same
practice replay (final 0.7880, drawdown 21.2%, 440 trades): it buys every
up candle and sells every down candle, so fees and whipsaw eat it.

## Determinism

No randomness, no clock, no network, no environment reads. Every decision
is a pure function of the candles seen so far, so two runs give identical
answers on every line.
