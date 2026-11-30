# Sprint Momentum Bot

[![Competition](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/hadhi2004xx/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/hadhi2004xx/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the pumpfun-replay/v2 harness (agent-fun/replay/v2),
entered in [the $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7).

Strategy: a barbell. Offline analysis of the dev tape showed every
conventional signal (mid-tape momentum, breakouts, dips,
near-graduation buying) has a negative median forward return after
fees. The exception is very young coins whose real reserves compound
fast: a fat right tail over a poor median, which pays only with a
wide trailing stop. So the bot makes two kinds of trades: small tail
bets on young coins whose real reserves grew 1.8x in 100 slots
(-30% stop, trailing stop armed at +25% and triggered at 70% of the
peak, 1,200-slot time stop), and 0.011 SOL filler round trips on
deep, stable coins that clear the 20-coin round-trip guardrail.
Everything else stays in cash. All decisions are deterministic
functions of the event stream.
