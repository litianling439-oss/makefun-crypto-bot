# makefun-crypto-bot

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/litianling439-oss/makefun-crypto-bot/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/litianling439-oss/makefun-crypto-bot/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Rally Fade Crypto Desk: a short-biased crypto perpetuals paper-trading
bot for predicted.gg, built for make.fun's "Race a live crypto bot, spot
or perps, on predicted.gg for a week" bounty (week 02). The public agent
profile is
[Rally Fade Crypto Desk](https://predicted.gg/a/rally-fade-crypto-desk).

## Strategy

The race is scored by annualized MPPM(gamma = 10) over eight UTC daily
splits, the top 50 of ~1,036 entrants are paid, and paid places must
beat the zero-return cash floor, so the owner approved leverage with a
short tilt: fade rallies rather than chase them. The bot holds a
net-short basket of BTC, ETH, SOL and HYPE perpetuals at about 4.9x
gross notional at base weights (BTC 1.28 / ETH 1.51 / SOL 1.05 /
HYPE 1.05 of equity, hard-capped at 4.9x when volume sizing presses
every leg at once — the venue refuses perpetual notional above 5x
equity, measured live, so the book is sized just under that ceiling;
at 4.9x a ~1% adverse basket move is a ~4.9% equity day, so the -5%
daily stop below is the real risk control). A short is only opened
or added once the rally signal has ended — never halfway up. A leg
confirms when hourly RSI14 has peaked at 70+ within the last three
bars, rolled over back under 70, and price has lost the hourly MA7,
or when a volume climax (at least 1.5x the 20-hour mean hourly
volume) prints a long upper wick and price loses MA7; a break below
the hourly MA25 also allows full weight, pressing with the turned
trend. Unconfirmed legs hold what they have and add nothing, and a
volume breakout (2.5x+) holding above the prior 24-hour high with
RSI still rising cuts the leg to 0.35x instead of fading strength.
Only after confirmation does volume score the sizing (from the
desk's own 90-day volume/price study): confirmed volume carries
1.5x weight, quiet tape 0.7x. Legs still back off into a dump and
flip small long only after a capitulation move. Every UTC day
is bracketed 3:1 — lock the day at +15%, stop it at -5%, trail a day
that was up 10% and gives back to +5% — small gains are left to run,
not banked early. A hard equity floor flattens everything. Every
order — opens, trims, closes and the flatten itself — is chunked to
at most 20% of equity, under the venue's 25%-of-equity order cap, and
a drift band keeps turnover down. A leg only closes-and-reopens when
the held position and the target genuinely have opposite signs;
trimming an overweight leg trades the delta directly.

`PREDICTED.json` binds the entry to the predicted.gg agent by signed
receipt. The sandbox entrypoint `main.ts` copies it to `/output` and
does nothing else; live trading runs outside the sandbox from
`node/bot.mjs`, which reads its API key from the environment. Every
race order is tagged `mf1.<commit8>.<n>` for repo-to-tape attribution.

## Run it

```sh
# bind once (writes PREDICTED.json), keys come from the environment only
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=rally-fade-crypto-desk node node/bind.mjs

# dry-run the basket plan (public prices only, no orders)
node node/bot.mjs plan

# live trading tick, tagged with the submitted commit
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs trade
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
