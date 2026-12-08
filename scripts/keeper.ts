/**
 * Pulse keeper: opens rolling SOL up/down markets (5m, 15m, 1h) and settles them
 * using Pyth's exact historical close price from Hermes (with mainnet fallback).
 *
 *   pnpm keeper            # runs forever
 *   pnpm keeper --once     # one tick, then exit (handy for testing)
 *
 * Env:
 *   DEVNET_RPC       (default public devnet — use OrbitFlare for reliability)
 *   PYTH_RPC         (default public mainnet)
 *   PYTH_HERMES_URL  (default https://hermes.pyth.network)
 *   KEEPER_WALLET    (default ./keeper-wallet.json, created if missing; devnet only)
 *   KEEPER_SECRET_KEY (optional: the wallet as a JSON byte array or base58, used instead of the file)
 *   KEEPER_CADENCES  (comma-separated subset of 5m,15m,1h; default all)
 *
 * Every tick (5 s):
 *   1. reads live SOL/USD from Pyth's on-chain feed account on mainnet,
 *   2. for each enabled cadence (5m, 15m, 1h), opens the current round if missing:
 *      "Pulse <cadence> | SOL > $<strike> | HH:MM UTC", seeded at 50%,
 *   3. resolves every expired market with the first Pyth price published at or
 *      after its exact endTs (via Pyth Hermes historical API), writing the receipt
 *      into a Memo instruction in the same transaction,
 *   4. claims the keeper's LP residuals and winnings from settled markets,
 *      retrying transient RPC errors instead of leaking liquidity.
 */
import fs from "node:fs";
import bs58 from "bs58";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient, mapAnchorError, type MarketAccount } from "@pm-amm/sdk";
import {
  CADENCES,
  DEVNET_USDC,
  MARKET_ACCOUNT_SIZE,
  MEMO_PROGRAM_ID,
  PROGRAM_ID,
  PYTH_HERMES_BASE,
  decodeName,
  marketName,
  parseMarketName,
  readPythHistoricalSolUsd,
  readPythSolUsd,
  receiptMemo,
  type PythPrice,
} from "../src/lib/pulse";

const DEVNET_RPC = process.env.DEVNET_RPC || "https://api.devnet.solana.com";
const PYTH_RPC = process.env.PYTH_RPC || "https://api.mainnet-beta.solana.com";
const HERMES_URL = process.env.PYTH_HERMES_URL || PYTH_HERMES_BASE;
const WALLET_FILE = process.env.KEEPER_WALLET || "./keeper-wallet.json";
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
const TICK_MS = 5_000;
const MARKETS_REFRESH_MS = 20_000;
/** Don't open a market on a price older than this. */
const MAX_PRICE_AGE_OPEN = 120;
/** Never open a round with less than this left (the program's minimum is 300 s). */
const MIN_DURATION = 315;
/** Max skew allowed if falling back to live mainnet Pyth when Hermes is unreachable. */
const MAX_FALLBACK_SETTLE_SKEW = 30;
/** Claim LP residuals and winnings only for rounds that ended within this many seconds. */
const HOUSEKEEPING_WINDOW = 3 * 60 * 60;
/** Rounds expired longer than this are not retried each tick. */
const STALE_SETTLE_SECS = 10 * 60;
const staleLogged = new Set<string>();

const enabledCadences = (() => {
  const raw = process.env.KEEPER_CADENCES?.trim();
  if (!raw) return CADENCES;
  const set = new Set(raw.split(",").map((s) => s.trim()));
  const filtered = CADENCES.filter((c) => set.has(c.label));
  return filtered.length ? filtered : CADENCES;
})();

const once = process.argv.includes("--once");
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);
const nowSecs = () => Math.floor(Date.now() / 1000);

function loadWallet(): Keypair {
  // On a server (Fly), the key comes from a secret: a JSON byte array or base58
  const secret = process.env.KEEPER_SECRET_KEY?.trim();
  if (secret) {
    return Keypair.fromSecretKey(
      secret.startsWith("[") ? Uint8Array.from(JSON.parse(secret)) : bs58.decode(secret),
    );
  }
  if (fs.existsSync(WALLET_FILE)) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
  }
  const kp = Keypair.generate();
  fs.writeFileSync(WALLET_FILE, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  log(`created ${WALLET_FILE} (devnet only)`);
  return kp;
}

const kp = loadWallet();
const devnet = new Connection(DEVNET_RPC, "confirmed");
const mainnet = new Connection(PYTH_RPC, "confirmed");
const client = PmAmmClient.fromProvider(
  new AnchorProvider(devnet, new Wallet(kp), { commitment: "confirmed" }),
  PROGRAM_ID,
  DEVNET_USDC,
);

interface Ours {
  pda: PublicKey;
  account: MarketAccount;
  name: string;
  strike: number;
  cadence: string;
  endTs: number;
}

let markets: Ours[] = [];
let marketsAt = 0;
let lastFaucet = 0;
const lpClaimed = new Set<string>();
const winningsClaimed = new Set<string>();

async function refreshMarkets(force = false) {
  if (!force && Date.now() - marketsAt < MARKETS_REFRESH_MS) return;
  const ns = client.program.account as unknown as {
    market: {
      all(f: unknown[]): Promise<{ publicKey: PublicKey; account: MarketAccount }[]>;
    };
  };
  const all = await ns.market.all([
    { dataSize: MARKET_ACCOUNT_SIZE },
    { memcmp: { offset: 8, bytes: kp.publicKey.toBase58() } },
  ]);
  markets = all.flatMap(({ publicKey, account }) => {
    const name = decodeName(account.name as unknown as number[]);
    const meta = parseMarketName(name);
    if (!meta) return [];
    return [
      {
        pda: publicKey,
        account,
        name,
        strike: meta.strike,
        cadence: meta.cadence,
        endTs: account.endTs.toNumber(),
      },
    ];
  });
  marketsAt = Date.now();
}

async function balances() {
  const ata = getAssociatedTokenAddressSync(DEVNET_USDC, kp.publicKey);
  const [lamports, usdc] = await Promise.all([
    devnet.getBalance(kp.publicKey),
    devnet
      .getTokenAccountBalance(ata)
      .then((b) => Number(b.value.uiAmount ?? 0))
      .catch(() => 0),
  ]);
  return { sol: lamports / LAMPORTS_PER_SOL, usdc };
}

async function ensureFunds() {
  const b = await balances();
  // Enough to seed one round of every cadence at once
  const need = enabledCadences.reduce((t, c) => t + c.liquidity, 0);
  if (b.sol >= 0.1 && b.usdc >= need) return b;
  if (Date.now() - lastFaucet < 60 * 60 * 1000) return b;
  lastFaucet = Date.now();
  const res = await fetch(FAUCET, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: kp.publicKey.toBase58() }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    signature?: string;
    amount?: number;
    sol?: number;
    error?: string;
  };
  if (!res.ok || !body.signature) {
    log(`faucet refused (${res.status}): ${body.error ?? "unknown"}`);
    return b;
  }
  await devnet.confirmTransaction(body.signature, "confirmed");
  log(`faucet: +${body.amount} mUSDC, +${body.sol ?? 0} SOL`);
  return balances();
}

/** Round end for a cadence: the next multiple of `secs`, or the one after if too close. */
function roundEnd(secs: number, now = nowSecs()): number {
  let end = (Math.floor(now / secs) + 1) * secs;
  if (end - now < MIN_DURATION) end += secs;
  return end;
}

async function openRounds(price: PythPrice) {
  const now = nowSecs();
  if (now - price.publishTime > MAX_PRICE_AGE_OPEN) {
    log(`Pyth price is ${now - price.publishTime}s old, not opening markets`);
    return;
  }
  for (const c of enabledCadences) {
    // Keep at most one active round per short cadence until <45s remain on it.
    if (c.secs <= 300) {
      const activeTurbo = markets.some(
        (m) => m.cadence === c.label && !m.account.resolved && m.endTs - now > 45,
      );
      if (activeTurbo) continue;
    }

    const end = roundEnd(c.secs, now);
    const exists = markets.some((m) => m.cadence === c.label && Math.abs(m.endTs - end) <= 10);
    if (exists) continue;

    const b = await balances();
    if (b.sol < 0.05 || b.usdc < c.liquidity) {
      log(`low funds (${b.sol.toFixed(3)} SOL, ${b.usdc} mUSDC): skipping ${c.label} round`);
      continue;
    }

    const strike = Math.round(price.price * 100) / 100;
    const name = marketName(c.label, strike, end);
    const durationSecs = end - nowSecs();
    if (durationSecs < 305) continue;

    const { marketId, marketPda } = await client.send.createMarket({
      name,
      durationSecs,
      initialPriceBps: 5000,
      depositUsdc: c.liquidity,
    });
    log(`opened #${marketId} ${marketPda.slice(0, 8)} "${name}"`);
    await refreshMarkets(true);
  }
}

async function resolveExpired(livePrice: PythPrice) {
  const now = nowSecs();
  for (const m of markets) {
    if (m.account.resolved || now < m.endTs) continue;
    // Without a Hermes key, only a live price within MAX_FALLBACK_SETTLE_SKEW can settle a
    // round, so one that missed it can't be settled here. Skip it so it doesn't slow every tick.
    if (now - m.endTs > STALE_SETTLE_SECS) {
      if (!staleLogged.has(m.pda.toBase58())) {
        staleLogged.add(m.pda.toBase58());
        log(`skipping ${m.pda.toBase58().slice(0, 8)}: expired ${now - m.endTs}s ago, needs a Hermes key to settle`);
      }
      continue;
    }

    // Prefer Pyth Hermes historical lookup for the exact first price at/after m.endTs.
    let settlePrice: PythPrice | null = null;
    let source: "hermes" | "mainnet" = "hermes";

    try {
      const h = await readPythHistoricalSolUsd(m.endTs, HERMES_URL);
      if (h.publishTime >= m.endTs) {
        settlePrice = h;
      }
    } catch (e) {
      log(
        `Hermes lookup failed for ${m.pda.toBase58().slice(0, 8)} (${e instanceof Error ? e.message : e})`,
      );
    }

    if (!settlePrice) {
      // Only fall back to live mainnet price if it is within MAX_FALLBACK_SETTLE_SKEW of close.
      if (
        livePrice.publishTime >= m.endTs &&
        livePrice.publishTime - m.endTs <= MAX_FALLBACK_SETTLE_SKEW
      ) {
        settlePrice = livePrice;
        source = "mainnet";
      } else {
        log(
          `waiting for Hermes historical price for ${m.pda.toBase58().slice(0, 8)} (expired ${now - m.endTs}s ago)`,
        );
        continue;
      }
    }

    const side = settlePrice.price > m.strike ? "yes" : "no";
    const memo = receiptMemo({ strike: m.strike, ...settlePrice, side, source });
    const ixs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
      await client.ix.resolveMarket({ signer: kp.publicKey, market: m.pda, side }),
      new TransactionInstruction({
        programId: MEMO_PROGRAM_ID,
        keys: [{ pubkey: kp.publicKey, isSigner: true, isWritable: false }],
        data: Buffer.from(memo, "utf8"),
      }),
    ];
    try {
      const sig = await client.sendIxs(ixs);
      log(
        `resolved ${m.pda.toBase58().slice(0, 8)} ${side.toUpperCase()} (${source}): SOL $${settlePrice.price.toFixed(4)} vs strike $${m.strike} (${sig.slice(0, 10)}…)`,
      );
      m.account.resolved = true;
    } catch (e) {
      log(`resolve failed for ${m.pda.toBase58().slice(0, 8)}:`, mapAnchorError(e)?.name ?? e);
    }
  }
}

/** Whether an error definitively means there is nothing left to claim (safe not to retry). */
function isTerminalClaimError(e: unknown): boolean {
  const err = mapAnchorError(e);
  if (err) {
    // Anchor program errors (6000+) or AccountNotInitialized (3012) are deterministic on-chain states.
    return err.code === 3012 || err.code >= 6000;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes("AccountNotInitialized") || msg.includes("Account does not exist");
}

/** Get the keeper's liquidity back out of settled markets, retrying transient RPC failures. */
async function housekeeping() {
  // Only recent rounds: older ones were claimed by earlier runs (the claimed sets aren't
  // persisted), and re-trying hundreds of them blocked the tick past settlement windows.
  const since = nowSecs() - HOUSEKEEPING_WINDOW;
  for (const m of markets) {
    if (!m.account.resolved || m.endTs < since) continue;
    const key = m.pda.toBase58();

    if (!lpClaimed.has(key)) {
      try {
        await client.send.claimLpResiduals(m.pda);
        lpClaimed.add(key);
        log(`claimed LP residuals ${key.slice(0, 8)}`);
      } catch (e) {
        if (isTerminalClaimError(e)) {
          lpClaimed.add(key);
        } else {
          log(`claimLpResiduals transient error ${key.slice(0, 8)} (will retry):`, mapAnchorError(e)?.name ?? (e instanceof Error ? e.message.split("\n")[0] : e));
        }
      }
    }

    if (!winningsClaimed.has(key)) {
      try {
        await client.send.claimWinnings(m.pda);
        winningsClaimed.add(key);
        log(`claimed keeper winnings ${key.slice(0, 8)}`);
      } catch (e) {
        if (isTerminalClaimError(e)) {
          winningsClaimed.add(key);
        } else {
          log(`claimWinnings transient error ${key.slice(0, 8)} (will retry):`, mapAnchorError(e)?.name ?? (e instanceof Error ? e.message.split("\n")[0] : e));
        }
      }
    }
  }
}

async function tick() {
  await refreshMarkets();
  const price = await readPythSolUsd(mainnet);
  await resolveExpired(price);
  await openRounds(price);
  await housekeeping();
}

async function main() {
  log(`keeper ${kp.publicKey.toBase58()}`);
  log(`set NEXT_PUBLIC_KEEPER=${kp.publicKey.toBase58()} · cadences: ${enabledCadences.map((c) => c.label).join(",")}`);
  const b = await ensureFunds();
  log(`balance ${b.sol.toFixed(3)} SOL · ${b.usdc} mUSDC`);
  await refreshMarkets(true);
  log(`${markets.length} Pulse markets on-chain`);
  for (;;) {
    try {
      await tick();
      if (nowSecs() % 600 < TICK_MS / 1000) await ensureFunds();
    } catch (e) {
      log("tick error:", e instanceof Error ? e.message : e);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
