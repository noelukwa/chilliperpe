import fs from "node:fs";
import bs58 from "bs58";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

export const dynamic = "force-dynamic";

/**
 * Devnet gas station: tops up a player's burner wallet with a little SOL for fees,
 * when the pm-AMM faucet's SOL drip is dry. Paid by GAS_WALLET_SECRET (base58), or
 * the local keeper wallet in development.
 *
 * Hardened with per-wallet + per-IP rate limits, in-flight deduplication, a
 * reserve floor to protect keeper market creation, and post-confirmation accounting.
 */
const DRIP = 0.01;
const BELOW = 0.005;
const HOUR_MS = 60 * 60 * 1000;
const MAX_IP_DRIPS_PER_HOUR = 5;

const lastWalletDrip = new Map<string, number>();
const ipDrips = new Map<string, number[]>();
const inFlight = new Set<string>();
let cachedConn: { url: string; conn: Connection } | null = null;

function getConn(): Connection {
  const url =
    process.env.DEVNET_RPC ||
    process.env.NEXT_PUBLIC_DEVNET_RPC ||
    "https://solana-devnet-rpc.publicnode.com";
  if (!cachedConn || cachedConn.url !== url) {
    cachedConn = { url, conn: new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true }) };
  }
  return cachedConn.conn;
}

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

function gasWallet(): Keypair | null {
  try {
    if (process.env.GAS_WALLET_SECRET) {
      return Keypair.fromSecretKey(bs58.decode(process.env.GAS_WALLET_SECRET.trim()));
    }
    const file = process.env.KEEPER_WALLET || "./keeper-wallet.json";
    if (fs.existsSync(file)) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
    }
  } catch {
    return null;
  }
  return null;
}

export async function POST(req: Request) {
  let wallet: PublicKey;
  try {
    wallet = new PublicKey(((await req.json()) as { wallet: string }).wallet);
  } catch {
    return Response.json({ error: "bad wallet" }, { status: 400 });
  }

  const key = wallet.toBase58();
  const ip = clientIp(req);
  const now = Date.now();

  if (inFlight.has(key)) {
    return Response.json({ error: "top-up already in progress" }, { status: 429 });
  }

  const last = lastWalletDrip.get(key) ?? 0;
  if (now - last < HOUR_MS) {
    return Response.json({ error: "already topped up this hour" }, { status: 429 });
  }

  const recentIp = (ipDrips.get(ip) ?? []).filter((t) => now - t < HOUR_MS);
  if (ip !== "unknown" && recentIp.length >= MAX_IP_DRIPS_PER_HOUR) {
    return Response.json({ error: "too many top-ups from this network" }, { status: 429 });
  }

  const payer = gasWallet();
  if (!payer) return Response.json({ error: "gas station not configured" }, { status: 503 });

  inFlight.add(key);
  try {
    const conn = getConn();
    const reserveSol = Number(process.env.GAS_RESERVE_SOL || "0.25");
    const balance = (await conn.getBalance(wallet)) / LAMPORTS_PER_SOL;
    if (balance >= BELOW) return Response.json({ ok: true, sol: 0 });

    const payerBalance = (await conn.getBalance(payer.publicKey)) / LAMPORTS_PER_SOL;
    if (payerBalance < DRIP + reserveSol) {
      return Response.json({ error: "gas station reserve reached" }, { status: 503 });
    }

    const tx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: wallet,
        lamports: Math.round(DRIP * LAMPORTS_PER_SOL),
      }),
    );
    const signature = await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });

    // Record rate limits only after the transfer confirms.
    const doneAt = Date.now();
    lastWalletDrip.set(key, doneAt);
    if (ip !== "unknown") {
      ipDrips.set(ip, [...recentIp, doneAt]);
    }
    return Response.json({ ok: true, sol: DRIP, signature });
  } catch (e) {
    return Response.json(
      { error: e instanceof Error ? e.message.split("\n")[0] : "gas transfer failed" },
      { status: 502 },
    );
  } finally {
    inFlight.delete(key);
  }
}
