import {
  Connection,
  PublicKey,
  type ParsedTransactionWithMeta,
  type TokenBalance,
} from "@solana/web3.js";
import { PmAmmClient, type MarketAccount } from "@pm-amm/sdk";
import { DEVNET_USDC, MARKET_ACCOUNT_SIZE, PROGRAM_ID } from "@/lib/pulse";

export const dynamic = "force-dynamic";

/**
 * A wallet's own Pulse trades, read from its on-chain transactions. The client uses them
 * for cost basis (P&L %) and to mark entries on the chart.
 */
export interface Fill {
  signature: string;
  market: string;
  side: "yes" | "no";
  kind: "buy" | "sell" | "claim";
  usdc: number; // USDC paid (buy) or received (sell / claim), always positive
  tokens: number; // outcome tokens bought or sold, always positive
  blockTime: number;
}

const USDC = DEVNET_USDC.toBase58();

let cachedRpc: { url: string; conn: Connection; reader: PmAmmClient } | null = null;
function getRpc() {
  const url =
    process.env.DEVNET_RPC ||
    process.env.NEXT_PUBLIC_DEVNET_RPC ||
    "https://solana-devnet-rpc.publicnode.com";
  if (!cachedRpc || cachedRpc.url !== url) {
    const conn = new Connection(url, {
      commitment: "confirmed",
      disableRetryOnRateLimit: true,
    });
    cachedRpc = { url, conn, reader: PmAmmClient.readOnly(conn, PROGRAM_ID, DEVNET_USDC) };
  }
  return cachedRpc;
}
function getKeeper() {
  return (
    process.env.NEXT_PUBLIC_KEEPER || "6knYe1WpVUfsVdQdTMyybHh5LrQDxwzjLUW4irqj9zNu"
  );
}

/** mint → { market, side } for every keeper market, refreshed every 30 s. */
let mintCache: {
  at: number;
  map: Map<string, { market: string; side: "yes" | "no" }>;
} | null = null;
async function mintMap() {
  if (mintCache && Date.now() - mintCache.at < 30_000) return mintCache.map;
  const { reader } = getRpc();
  const ns = reader.program.account as unknown as {
    market: {
      all(
        f: unknown[],
      ): Promise<{ publicKey: PublicKey; account: MarketAccount }[]>;
    };
  };
  const all = await ns.market.all([
    { dataSize: MARKET_ACCOUNT_SIZE },
    { memcmp: { offset: 8, bytes: getKeeper() } },
  ]);
  const map = new Map<string, { market: string; side: "yes" | "no" }>();
  for (const { publicKey, account } of all) {
    map.set(account.yesMint.toBase58(), {
      market: publicKey.toBase58(),
      side: "yes",
    });
    map.set(account.noMint.toBase58(), {
      market: publicKey.toBase58(),
      side: "no",
    });
  }
  mintCache = { at: Date.now(), map };
  return map;
}

/** Confirmed transactions never change: cache each signature's parsed fills forever. */
const txCache = new Map<string, Fill[]>();

function balanceDelta(
  tx: ParsedTransactionWithMeta,
  owner: string,
  mint: string,
) {
  const sum = (bs: TokenBalance[] | null | undefined) =>
    (bs ?? [])
      .filter((b) => b.owner === owner && b.mint === mint)
      .reduce((s, b) => s + Number(b.uiTokenAmount.uiAmount ?? 0), 0);
  return sum(tx.meta?.postTokenBalances) - sum(tx.meta?.preTokenBalances);
}

function parseFills(
  sig: string,
  tx: ParsedTransactionWithMeta,
  wallet: string,
  mints: Map<string, { market: string; side: "yes" | "no" }>,
): Fill[] {
  if (!tx.meta || tx.meta.err) return [];
  const logs = tx.meta.logMessages ?? [];
  const isSwap = logs.some((l) => l.includes("Instruction: Swap"));
  const isClaim = logs.some((l) => l.includes("Instruction: ClaimWinnings"));
  if (!isSwap && !isClaim) return [];

  const touched = new Set(
    [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]
      .filter((b) => b.owner === wallet && mints.has(b.mint))
      .map((b) => b.mint),
  );
  const usdcDelta = balanceDelta(tx, wallet, USDC);
  const blockTime = tx.blockTime ?? Math.floor(Date.now() / 1000);
  const out: Fill[] = [];
  for (const mint of touched) {
    const { market, side } = mints.get(mint)!;
    const d = balanceDelta(tx, wallet, mint);
    if (Math.abs(d) < 1e-6) continue;
    const kind: Fill["kind"] = isClaim ? "claim" : d > 0 ? "buy" : "sell";
    out.push({
      signature: sig,
      market,
      side,
      kind,
      // A claim can redeem several mints in one tx; split USDC by tokens (claims pay 1:1)
      usdc: kind === "claim" ? Math.abs(d) : Math.abs(usdcDelta),
      tokens: Math.abs(d),
      blockTime,
    });
  }
  return out;
}

export async function GET(req: Request) {
  const wallet = new URL(req.url).searchParams.get("wallet");
  let owner: PublicKey;
  try {
    owner = new PublicKey(wallet ?? "");
  } catch {
    return Response.json(
      { error: "valid wallet required", fills: [] },
      { status: 400 },
    );
  }
  try {
    const { conn } = getRpc();
    const mints = await mintMap();
    const sigs = await conn.getSignaturesForAddress(owner, { limit: 60 });

    const deadline = Date.now() + 6_000;
    const todo = sigs
      .filter((s) => !s.err && !txCache.has(s.signature))
      .map((s) => s.signature);
    let i = 0;
    const worker = async () => {
      while (i < todo.length && Date.now() < deadline) {
        const sig = todo[i++];
        try {
          const tx = await conn.getParsedTransaction(sig, {
            maxSupportedTransactionVersion: 0,
          });
          if (tx)
            txCache.set(sig, parseFills(sig, tx, owner.toBase58(), mints));
        } catch {
          return; // rate-limited: finish on the next poll
        }
      }
    };
    await Promise.all([worker(), worker()]);

    const fills = sigs.flatMap((s) => txCache.get(s.signature) ?? []);
    fills.sort((a, b) => a.blockTime - b.blockTime);
    return Response.json({ fills, complete: i >= todo.length });
  } catch (e) {
    return Response.json(
      { error: e instanceof Error ? e.message : String(e), fills: [] },
      { status: 502 }, // the RPC failed (usually rate-limited); the client keeps its last fills
    );
  }
}
