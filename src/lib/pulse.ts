/**
 * Shared by the keeper (scripts/keeper.ts) and the web app.
 *
 * Pulse runs rolling "Will SOL be above $X at HH:MM UTC?" markets on the
 * pm-AMM (devnet), and settles them from Pyth's SOL/USD price feed
 * (mainnet PriceUpdateV2 + Hermes historical proof at the exact close timestamp).
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { capitalPhi } from "@pm-amm/sdk/math";

export const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const DEVNET_USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** Pyth SOL/USD price feed account (shard 0, sponsored, kept fresh) on Solana mainnet. */
export const PYTH_SOL_USD = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
export const PYTH_SOL_USD_FEED_ID =
  "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const PYTH_HERMES_BASE = "https://hermes.pyth.network";

/** Market account size for the current layout (filters out old devnet test markets). */
export const MARKET_ACCOUNT_SIZE = 443;

export interface Cadence {
  /** Short label used in the market name, e.g. "5m", "15m", "1h". */
  label: string;
  /** Length of a round in seconds; markets end on multiples of this. */
  secs: number;
  /** Starting liquidity, mUSDC. The pool shrinks with √(time left), so this is its peak. */
  liquidity: number;
  /**
   * New buys stop this many seconds before the close. By then the pool is a small fraction
   * of its seed and the outcome is nearly decided, so a buy mostly pays slippage.
   * Cashing out stays open until the end.
   */
  buyCloseSecs: number;
}

export const CADENCES: Cadence[] = [
  { label: "5m", secs: 5 * 60, liquidity: 150, buyCloseSecs: 30 },
  { label: "15m", secs: 15 * 60, liquidity: 300, buyCloseSecs: 60 },
  { label: "1h", secs: 60 * 60, liquidity: 600, buyCloseSecs: 120 },
];

/** Seconds before the close when buying stops for a round of this cadence. */
export const buyCloseSecs = (cadence: string) =>
  CADENCES.find((c) => c.label === cadence)?.buyCloseSecs ?? 60;

// ---- Pyth --------------------------------------------------------------------

export interface PythPrice {
  price: number;
  conf: number;
  /** Unix seconds when Pyth published this price. */
  publishTime: number;
}

export interface PricePoint {
  t: number;
  p: number;
}

/**
 * Decode a Pyth PriceUpdateV2 account:
 *   8 discriminator · 32 write_authority · verification_level (Partial = 2 bytes, Full = 1)
 *   · PriceFeedMessage { feed_id 32, price i64, conf u64, exponent i32, publish_time i64, … }
 */
export function decodePythPriceUpdate(data: Uint8Array): PythPrice {
  if (data.byteLength < 100) {
    throw new Error(`Pyth PriceUpdateV2 buffer too short (${data.byteLength} bytes)`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8 + 32;
  o += data[o] === 0 ? 2 : 1; // verification level
  o += 32; // feed id
  const price = view.getBigInt64(o, true);
  const conf = view.getBigUint64(o + 8, true);
  const expo = view.getInt32(o + 16, true);
  const publishTime = Number(view.getBigInt64(o + 20, true));
  const scale = 10 ** expo;
  return { price: Number(price) * scale, conf: Number(conf) * scale, publishTime };
}

export async function readPythSolUsd(mainnet: Connection): Promise<PythPrice> {
  const info = await mainnet.getAccountInfo(PYTH_SOL_USD, "confirmed");
  if (!info) throw new Error("Pyth SOL/USD account not found");
  return decodePythPriceUpdate(info.data);
}

/** Verifiable Hermes URL for the first Pyth SOL/USD price published at or after `publishTime`. */
export function pythHermesProofUrl(publishTime: number): string {
  return `${PYTH_HERMES_BASE}/v2/updates/price/${publishTime}?ids[]=${PYTH_SOL_USD_FEED_ID}&parsed=true`;
}

/**
 * Read the exact historical SOL/USD price at or immediately after `targetTs` from Pyth Hermes.
 * Ensures settlement matches the round's exact close time even if the keeper restarts or lags.
 */
export async function readPythHistoricalSolUsd(
  targetTs: number,
  hermesBase = PYTH_HERMES_BASE,
  apiKey = typeof process !== "undefined" ? process.env.PYTH_API_KEY : undefined,
): Promise<PythPrice> {
  const url = `${hermesBase}/v2/updates/price/${targetTs}?ids[]=${PYTH_SOL_USD_FEED_ID}&parsed=true`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Pyth Hermes ${res.status}`);
  const body = (await res.json()) as {
    parsed?: Array<{
      price?: { price: string; conf: string; expo: number; publish_time: number };
    }>;
  };
  const p = body.parsed?.[0]?.price;
  if (!p) throw new Error("Pyth Hermes returned no parsed price");
  const scale = 10 ** p.expo;
  return {
    price: Number(p.price) * scale,
    conf: Number(p.conf) * scale,
    publishTime: Number(p.publish_time),
  };
}

// ---- Fair odds (Black-Scholes digital option) --------------------------------

const SECS_PER_YEAR = 365.25 * 24 * 3600;
export const DEFAULT_ANNUALIZED_VOL = 0.85;

/**
 * Estimate annualized realized volatility from a sorted series of `{ t, p }` points.
 * Falls back to `DEFAULT_ANNUALIZED_VOL` (85%) when fewer than 6 valid intervals exist.
 */
export function estimateAnnualizedVol(points: PricePoint[]): number {
  if (points.length < 6) return DEFAULT_ANNUALIZED_VOL;
  const normalizedReturns: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].t - points[i - 1].t;
    const p0 = points[i - 1].p;
    const p1 = points[i].p;
    if (dt <= 0 || p0 <= 0 || p1 <= 0) continue;
    const r = Math.log(p1 / p0);
    // Annualized variance contribution per interval: r^2 / (dt / SECS_PER_YEAR)
    normalizedReturns.push((r * r) / (dt / SECS_PER_YEAR));
  }
  if (normalizedReturns.length < 5) return DEFAULT_ANNUALIZED_VOL;
  const meanVar =
    normalizedReturns.reduce((acc, v) => acc + v, 0) / normalizedReturns.length;
  const vol = Math.sqrt(meanVar);
  if (!Number.isFinite(vol) || vol <= 0) return DEFAULT_ANNUALIZED_VOL;
  // Clamp to sensible SOL short-horizon annualized volatility bounds [35%, 220%].
  return Math.min(2.2, Math.max(0.35, vol));
}

/**
 * Theoretical Black-Scholes risk-neutral probability that SOL finishes above `strike`:
 *   P(S_T > K) = Phi(ln(S / K) / (sigma * sqrt(tau)))
 * Uses the exact same Gaussian CDF (Phi) that underlies the pm-AMM invariant.
 */
export function fairUpProbability(
  spot: number,
  strike: number,
  secondsLeft: number,
  annualizedVol = DEFAULT_ANNUALIZED_VOL,
): number {
  if (spot <= 0 || strike <= 0) return 0.5;
  if (secondsLeft <= 0) return spot > strike ? 1 : 0;
  const tau = secondsLeft / SECS_PER_YEAR;
  const denom = annualizedVol * Math.sqrt(tau);
  if (denom <= 0) return spot > strike ? 1 : 0;
  const d2 = Math.log(spot / strike) / denom;
  const p = capitalPhi(d2);
  return Math.min(0.99, Math.max(0.01, p));
}

// ---- market names ------------------------------------------------------------

export interface PulseMarketMeta {
  cadence: string;
  asset: "SOL";
  strike: number;
}

const NAME_RE = /^Pulse (\w+) \| SOL > \$(\d+(?:\.\d+)?) \| \d\d:\d\d UTC$/;

/** e.g. "Pulse 15m | SOL > $72.48 | 14:30 UTC" (on-chain names are 1..64 bytes). */
export function marketName(cadence: string, strike: number, endTs: number): string {
  const hhmm = new Date(endTs * 1000).toISOString().slice(11, 16);
  return `Pulse ${cadence} | SOL > $${strike.toFixed(2)} | ${hhmm} UTC`;
}

export function parseMarketName(name: string): PulseMarketMeta | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  return { cadence: m[1], asset: "SOL", strike: Number(m[2]) };
}

/** On-chain names are fixed-size byte arrays padded with zeros. */
export function decodeName(bytes: number[]): string {
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(Uint8Array.from(end === -1 ? bytes : bytes.slice(0, end)));
}

/** Settlement receipt written as a memo in the resolve transaction. */
export function receiptMemo(r: {
  strike: number;
  price: number;
  conf: number;
  publishTime: number;
  side: "yes" | "no";
  source?: "hermes" | "mainnet";
}): string {
  return JSON.stringify({
    pulse: 1,
    oracle: "pyth",
    source: r.source ?? "hermes",
    feed: PYTH_SOL_USD_FEED_ID,
    account: PYTH_SOL_USD.toBase58(),
    cluster: "mainnet-beta",
    strike: r.strike,
    price: Number(r.price.toFixed(6)),
    conf: Number(r.conf.toFixed(6)),
    publishTime: r.publishTime,
    outcome: r.side,
  });
}

export interface Receipt {
  strike: number;
  price: number;
  conf: number;
  publishTime: number;
  outcome: "yes" | "no";
  account: string;
  source?: string;
}

export function parseReceipt(memo: string): Receipt | null {
  // Parsed memo logs look like: `[len] {"pulse":1,...}`
  const start = memo.indexOf("{");
  if (start === -1) return null;
  try {
    const j = JSON.parse(memo.slice(start));
    if (j.pulse !== 1) return null;
    return {
      strike: j.strike,
      price: j.price,
      conf: j.conf,
      publishTime: j.publishTime,
      outcome: j.outcome,
      account: j.account,
      source: typeof j.source === "string" ? j.source : undefined,
    };
  } catch {
    return null;
  }
}
