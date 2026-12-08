# chilliperpe

Zero-liquidation **5m, 15m, and 1h SOL/USD binary perps** on Solana, priced by the [PREDICT pm-AMM](https://predict-pm-amm.dev) and automatically settled from **Pyth's SOL/USD price feed** with verifiable on-chain receipts.

Built for the Solana Foundation's [Perps & Prediction Markets Hackathon](https://hackathons.solana.com/hackathons/perps-and-prediction-markets).

**Live demo: [chilliperpe.tobolabs.workers.dev](https://chilliperpe.tobolabs.workers.dev/)**. Open it and you get a funded devnet practice wallet (100 mUSDC) automatically; no wallet extension needed.

---

## Why chilliperpe?

Short-expiry crypto directional markets are **0DTE, capped-risk, zero-liquidation perps**: take high-conviction 5m, 15m, or 1h views on SOL without getting wicked out mid-round, see your exact payout upfront, track live unrealized PnL% & entry markers on the chart, and close early in one tap.

- **Full-viewport IQ Option-style Liquid Glass terminal.** Live 1-minute candlesticks & smooth area mode, Pyth-anchored sub-second SSE price ticks, vertical Long/Short sentiment gauge, target strike line, expiry finish marker, and a right-hand `LONG`/`SHORT` trade dock with `+XX%` profit preview.
- **One tap, zero wallet setup.** Visitors immediately receive an auto-funded devnet practice wallet (1,000 mUSDC + devnet SOL) for popup-free trading, instant mid-round **Close / Cash out**, and **atomic Claim All** across multiple winning rounds in a single Solana transaction.
- **Live Black-Scholes Fair Odds vs. pm-AMM Odds.** Compares the pm-AMM's live probability against a real-time Gaussian digital option fair value $\Phi(\ln(S/K)/(\sigma\sqrt{T-t}))$ estimated from live SOL/USD volatility, highlighting live model edge.
- **On-chain cost basis & entry markers.** Indexes the player's own pm-AMM fills to plot exact entry markers on the chart and compute real-time unrealized PnL % against live exit quotes.
- **Verifiable Pyth settlement receipts.** When a round expires, the keeper fetches the exact first price published at or after `endTs` from **Pyth Hermes** (falling back to the mainnet `PriceUpdateV2` feed [`7UVimf…LiE`](https://solscan.io/account/7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE) only within a tight skew window), resolves the market, and writes the price, confidence interval, and publish time into an SPL Memo in the same transaction. Every settled round links to the Solscan receipt, the exact historical Hermes proof, and the market PDA.
- **Live on-chain telemetry & leaderboard.** A cached indexer (`/api/stats`) tracks non-keeper volume, trades, unique traders, creator fees earned (1% of volume), active pool depth, a live trade tape, and a PnL leaderboard directly from on-chain pm-AMM transactions.

---

## Why the PREDICT pm-AMM?

Rolling micro-expiry markets expose the failure modes of every other prediction-market AMM:

| Market Design | Cold-Start Liquidity (100+ daily rounds) | Near-Expiry LP Risk | Upfront Payouts & Early Exit |
|---|---|---|---|
| **Dynamic pm-AMM (chilliperpe)** | Instant from a single LP deposit | **Uniform LVR** via $L_{\text{eff}} = L_0\sqrt{T-t}$ matching Brownian diffusion | Exact quotes + instant mid-round cash-out |
| **Order Book (CLOB)** | Thin; MMs won't quote 100+ short markets/day | Market makers pull quotes before close | Depends on resting book depth |
| **Static LMSR / CPMM** | Instant from a single LP | Severe adverse selection at $T - 30\text{s}$ | High slippage near $0$ / $1$; unbounded LVR |
| **Parimutuel Pool** | Needs opposing flow on both sides | No LP required | Final odds unknown until close; locked until expiry |

**Unit economics:** pm-AMM charges a 2% swap fee on the USDC leg, split **50% to the protocol DAO and 50% (1% of all volume) directly to the market creator**—providing a built-in revenue stream to fund keeper operations and deeper round liquidity.

---

## Why Solana & Path to Mainnet

- **Why Solana:** Sub-second confirmations and ~$0.00025 fees make 5m/15m rounds and atomic multi-round `Claim all` transactions economically viable, while Pyth publishes natively on Solana.
- **Mainnet migration:** The pm-AMM program (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) is already live on mainnet-beta—switching collateral is a one-constant change to Circle USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`), paired with embedded wallets / Wallet Standard replacing devnet `localStorage` burners.
- **Trustless settlement roadmap:** Today, pm-AMM `resolve_market` is authority-only, so chilliperpe uses a keeper with verifiable Hermes receipts. Because pm-AMM supports a **PDA as `market.authority`**, the next milestone is a compact Anchor resolver program that verifies Pyth `PriceUpdateV2` on-chain via CPI and resolves markets permissionlessly once `endTs` passes.

---

## Run Locally

```bash
pnpm install
pnpm keeper      # opens & settles 5m/15m/1h rounds (creates ./keeper-wallet.json on first run)
pnpm dev         # http://localhost:3000
```

The keeper wallet needs **devnet SOL** (~0.04 SOL rent per market; set `KEEPER_CADENCES=15m,1h` to conserve devnet SOL). Get devnet SOL at https://faucet.solana.com. Test mUSDC comes from the pm-AMM faucet automatically.

---

## Deploy to Cloudflare Workers

chilliperpe is pre-configured for **Cloudflare Workers** via `@opennextjs/cloudflare` (`open-next.config.ts` + `wrangler.jsonc`) with Workers-safe SSE streaming and `nodejs_compat`.

```bash
# 1. Authenticate Wrangler once
pnpm exec wrangler login

# 2. Set your dedicated devnet gas-station secret (base58 private key)
pnpm exec wrangler secret put GAS_WALLET_SECRET

# 3. (Recommended) Override public devnet RPC with OrbitFlare or Helius in wrangler.jsonc `vars`
#    NEXT_PUBLIC_DEVNET_RPC, DEVNET_RPC, NEXT_PUBLIC_KEEPER

# 4. Build & preview locally on workerd, or deploy straight to Cloudflare Workers
pnpm cf:preview
pnpm cf:deploy
```

*(Run `pnpm keeper` separately on a lightweight always-on host such as Railway, Fly.io, or a VPS so rounds continue opening and settling 24/7.)*

### Environment (`.env.local` / `wrangler.jsonc`)

| Var | Default | Notes |
|---|---|---|
| `NEXT_PUBLIC_DEVNET_RPC` / `DEVNET_RPC` | public devnet | Public devnet rate-limits heavily. Use the free OrbitFlare hackathon RPC. |
| `PYTH_RPC` | public mainnet | Server-side mainnet RPC for reading Pyth's SOL/USD `PriceUpdateV2` account. |
| `PYTH_HERMES_URL` | `https://hermes.pyth.network` | Historical Pyth proof endpoint used by the keeper for exact `endTs` settlement. |
| `NEXT_PUBLIC_KEEPER` | `6knYe1…zNu` | Keeper public key whose markets the app lists and indexes. |
| `KEEPER_CADENCES` | `5m,15m,1h` | Optional comma-separated subset of cadences opened by the keeper. |
| `GAS_WALLET_SECRET` | keeper wallet file | Base58 secret key of the gas-station wallet (`wrangler secret put` on Workers). |
| `GAS_RESERVE_SOL` | `0.25` | Minimum SOL reserve kept in the gas-station wallet to protect keeper operations. |

---

## Architecture & Open-Source Disclosure

- `scripts/keeper.ts`: opens rolling `5m`/`15m`/`1h` rounds, settles expired markets via Pyth Hermes exact-timestamp prices + on-chain Memo receipts, and reclaims LP residuals & keeper winnings with retry safety.
- `src/components/`: `TradingChart.tsx` (IQ Option-style candlestick/area chart, sentiment gauge, entry markers, strike & expiry lines), `TradeDock.tsx` (Liquid Glass order panel with `+XX%` profit preview & instant Close), `GlassDrawer.tsx` (Portfolio, Pyth Receipts, Live Tape, Leaderboard, Why pm-AMM).
- `src/lib/`: `pulse.ts` (Pyth `PriceUpdateV2` decoder, Hermes fetcher, realized vol & Black-Scholes fair odds), `usePulse.ts` (markets, raw integer SPL positions, batched receipts, fills & stats), `useLivePrice.ts` (Pyth-anchored SSE tick stream), `pnl.ts` (cost basis & live unrealized PnL%), `rpc.ts` (429-safe polling connection).
- `src/app/api/`: `price` (Pyth price + fallback), `price/stream` (Workers-safe SSE tick feed), `candles` (multi-exchange 1m OHLC), `fills` (wallet swap cost basis), `receipts` (cached inline-memo receipts), `stats` (cached non-keeper traction & leaderboard indexer), `gas` (rate-limited devnet SOL gas station).
- **Open-source kit disclosure:** `src/lib/burner.ts`, `src/lib/useBurnerWallet.ts`, and `src/lib/pm-amm-helpers.ts` are adapted from PREDICT's open-source hackathon kit (`https://predict-pm-amm.dev`), extended with our hardened `/api/gas` fallback.

Devnet play money only.
