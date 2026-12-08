import { Connection, PublicKey } from "@solana/web3.js";
import { MEMO_PROGRAM_ID, parseReceipt, type Receipt } from "@/lib/pulse";

export const dynamic = "force-dynamic";

export type ReceiptWithSig = Receipt & { signature: string };

let cachedConn: { url: string; conn: Connection } | null = null;
function getConn(): Connection {
  const url =
    process.env.DEVNET_RPC ||
    process.env.NEXT_PUBLIC_DEVNET_RPC ||
    "https://solana-devnet-rpc.publicnode.com";
  if (!cachedConn || cachedConn.url !== url) {
    cachedConn = {
      url,
      conn: new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true }),
    };
  }
  return cachedConn.conn;
}

/** Found receipts are immutable on-chain; negative lookups expire after 60 s. */
const foundCache = new Map<string, ReceiptWithSig>();
const missingCache = new Map<string, number>();
const MISSING_TTL_MS = 60_000;
const MAX_MARKETS_PER_REQ = 24;
const CONCURRENCY = 2;

async function lookupReceipt(market: PublicKey, deadline: number): Promise<ReceiptWithSig | null> {
  const key = market.toBase58();
  const cached = foundCache.get(key);
  if (cached) return cached;

  const missedAt = missingCache.get(key);
  if (missedAt && Date.now() - missedAt < MISSING_TTL_MS) return null;
  if (Date.now() > deadline) return null;

  try {
    const conn = getConn();
    // getSignaturesForAddress returns SPL Memo strings directly in `s.memo` (zero getParsedTransaction calls needed!)
    const sigs = await conn.getSignaturesForAddress(market, { limit: 6 });
    for (const s of sigs) {
      if (s.err || !s.memo) continue;
      const r = parseReceipt(s.memo);
      if (r) {
        const full: ReceiptWithSig = { ...r, signature: s.signature };
        foundCache.set(key, full);
        missingCache.delete(key);
        return full;
      }
    }

    // Fallback: inspect at most the 2 newest txs if RPC omitted inline memos
    for (const s of sigs.slice(0, 2)) {
      if (s.err || Date.now() > deadline) continue;
      const tx = await conn.getParsedTransaction(s.signature, {
        maxSupportedTransactionVersion: 0,
      });
      if (!tx) continue;
      for (const ix of tx.transaction.message.instructions) {
        if (!ix.programId.equals(MEMO_PROGRAM_ID)) continue;
        if ("parsed" in ix && typeof ix.parsed === "string") {
          const r = parseReceipt(ix.parsed);
          if (r) {
            const full: ReceiptWithSig = { ...r, signature: s.signature };
            foundCache.set(key, full);
            missingCache.delete(key);
            return full;
          }
        }
      }
    }

    missingCache.set(key, Date.now());
  } catch {
    // Transient RPC 429/error: don't negative-cache so next poll retries cleanly
  }
  return null;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const raw = (url.searchParams.get("markets") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_MARKETS_PER_REQ);

  const valid: PublicKey[] = [];
  for (const s of raw) {
    try {
      valid.push(new PublicKey(s));
    } catch {
      // skip invalid addresses
    }
  }

  const receipts: Record<string, ReceiptWithSig> = {};
  const deadline = Date.now() + 4_500;
  let cursor = 0;

  async function worker() {
    while (cursor < valid.length) {
      const pk = valid[cursor++];
      const r = await lookupReceipt(pk, deadline);
      if (r) receipts[pk.toBase58()] = r;
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, valid.length) }, worker));
  return Response.json({ receipts });
}
