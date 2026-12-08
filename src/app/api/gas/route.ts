import fs from "node:fs";
import bs58 from "bs58";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";

export const dynamic = "force-dynamic";

/**
 * Devnet faucet + gas station: funds a player's burner wallet with practice mUSDC and a
 * little SOL for fees (the pm-AMM faucet is offline). Paid by GAS_WALLET_SECRET (base58,
 * normally the keeper wallet, which holds the mUSDC), or the local keeper wallet in development.
 *
 * Hardened with per-wallet + per-IP rate limits, in-flight deduplication, a
 * reserve floor to protect keeper market creation, and post-confirmation accounting.
 */
const DRIP = 0.01;
const BELOW = 0.005;
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"); // mUSDC, 6 dp
const USDC_DRIP = 100;
const USDC_BELOW = 10;
const HOUR_MS = 60 * 60 * 1000;
const MAX_IP_DRIPS_PER_HOUR = 5;

const lastWalletDrip = new Map<string, number>();
const ipDrips = new Map<string, number[]>();
const inFlight = new Set<string>();
let cachedConn: { url: string; conn: Connection } | null = null;

function getConn(): Connection {
  const url = process.env.DEVNET_RPC || "https://solana-devnet.api.onfinality.io/public";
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

/**
 * Send and wait for "confirmed" by polling. sendAndConfirmTransaction listens on a
 * websocket, which never fires on Workers, so it hangs until the blockhash expires.
 */
async function sendAndPoll(conn: Connection, tx: Transaction, payer: Keypair): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = payer.publicKey;
  tx.sign(payer);
  const raw = tx.serialize();
  const signature = await conn.sendRawTransaction(raw, { maxRetries: 3 });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 750));
    const { value } = await conn.getSignatureStatuses([signature]);
    const st = value[0];
    if (st?.err) throw new Error(`transfer failed: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized") return signature;
    if (i % 4 === 3) {
      if ((await conn.getBlockHeight("confirmed")) > lastValidBlockHeight) throw new Error("transfer expired");
      await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
    }
  }
  throw new Error("transfer not confirmed in time");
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
    // Keep enough mUSDC for the keeper to seed new rounds.
    const reserveUsdc = Number(process.env.GAS_RESERVE_USDC || "2000");
    const userAta = getAssociatedTokenAddressSync(USDC_MINT, wallet);
    const payerAta = getAssociatedTokenAddressSync(USDC_MINT, payer.publicKey);
    const usdcOf = (ata: PublicKey) =>
      conn.getTokenAccountBalance(ata).then((b) => Number(b.value.uiAmount ?? 0)).catch(() => 0);
    const [userSol, userUsdc, payerSol, payerUsdc] = await Promise.all([
      conn.getBalance(wallet).then((l) => l / LAMPORTS_PER_SOL),
      usdcOf(userAta),
      conn.getBalance(payer.publicKey).then((l) => l / LAMPORTS_PER_SOL),
      usdcOf(payerAta),
    ]);

    const wantSol = userSol < BELOW;
    const wantUsdc = userUsdc < USDC_BELOW;
    if (!wantSol && !wantUsdc) return Response.json({ ok: true, sol: 0, usdc: 0 });
    // The ATA rent (~0.002 SOL) also comes out of the payer.
    if (payerSol < DRIP + 0.003 + reserveSol) {
      return Response.json({ error: "gas station reserve reached" }, { status: 503 });
    }
    const sendUsdc = wantUsdc && payerUsdc >= USDC_DRIP + reserveUsdc;
    if (wantUsdc && !sendUsdc && userUsdc === 0) {
      return Response.json({ error: "practice mUSDC is used up, try later" }, { status: 503 });
    }

    const tx = new Transaction();
    if (wantSol) {
      tx.add(
        SystemProgram.transfer({
          fromPubkey: payer.publicKey,
          toPubkey: wallet,
          lamports: Math.round(DRIP * LAMPORTS_PER_SOL),
        }),
      );
    }
    if (sendUsdc) {
      tx.add(
        createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, userAta, wallet, USDC_MINT),
        createTransferCheckedInstruction(payerAta, USDC_MINT, userAta, payer.publicKey, USDC_DRIP * 1_000_000, 6),
      );
    }
    if (tx.instructions.length === 0) return Response.json({ ok: true, sol: 0, usdc: 0 });
    const signature = await sendAndPoll(conn, tx, payer);

    // Record rate limits only after the transfer confirms.
    const doneAt = Date.now();
    lastWalletDrip.set(key, doneAt);
    if (ip !== "unknown") {
      ipDrips.set(ip, [...recentIp, doneAt]);
    }
    return Response.json({ ok: true, sol: wantSol ? DRIP : 0, usdc: sendUsdc ? USDC_DRIP : 0, signature });
  } catch (e) {
    return Response.json(
      { error: e instanceof Error ? e.message.split("\n")[0] : "gas transfer failed" },
      { status: 502 },
    );
  } finally {
    inFlight.delete(key);
  }
}
