# BTC Race 4h — Dip Ladder With a Rhythm Scalp

An entry for the make.fun bounty [BTC Race 4h](https://make.fun/bounty/btc-race-4h-20261201-1000): a bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper money, graded first on a frozen dev day and then live on the 4 hours after entries close.

![make.fun bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Andia86/makefun-btc-race-4h-20261201/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Andia86/makefun-btc-race-4h-20261201/reward.svg)

## The strategy

The race ranks plain net PnL over 240 unseen bars, but only for entries that make at least 20 filled trades with a maximum drawdown of 25% or less; every buy spends at least $100, and a full-size round trip costs about 26bps. The shape follows the bots that took the top five in the 2026-11-29 running of this race — dip buyers and mean-reverters with minimal trend exposure and drawdowns under 1% — and the winner there made exactly the 20-trade minimum, so the trade count is managed on purpose:

- **Dip ladder** — as the close stretches under the 1-hour EMA, rungs buy at 60 / 110 / 170 / 240bps below the mean, sized 12 / 12 / 11 / 11% of equity (85% total weight at most), each lot sold at +80bps over its entry.
- **Rhythm scalps** — when the close dips 35bps under the 30-minute EMA and no scalp is open, a $105 lot buys the dip and sells at +55bps or after 25 bars. If the order pace over the last 60 bars falls behind what the 20-trade bar needs, the scalp threshold loosens until pace recovers.
- **Trend core** — a 20%-of-equity sleeve around the 1-hour EMA with a 30bps band, active once the mean settles: enough to stay with a real trend, small enough that one bad hour cannot ride a full-size book down.
- **Drawdown brake** — equity 5% under its peak trims the book to 15% weight (oldest lots first); 9% under flattens it, and re-entry waits for a 20-bar reclaim of the mean.

Fills are reconciled from the position delta on the next bar, so every lot's quantity is the quantity that actually filled. One buy is sent per bar at most, and a 6-bar cooldown follows every order so a signal cannot re-fire while its own fill is still settling.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is).
- `vendor/makefun-bars.ts` — the kit's bars SDK, byte-identical to the kit's copy.
