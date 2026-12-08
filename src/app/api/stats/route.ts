import { Connection, PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { PmAmmClient, type MarketAccount } from "@pm-amm/sdk";
import { poolValue } from "@pm-amm/sdk/math";
import { marketState } from "@/lib/pm-amm-helpers";
import {
  DEVNET_USDC,
  MARKET_ACCOUNT_SIZE,
  PROGRAM_ID,
  decodeName,
  parseMarketName,
} from "@/lib/pulse";

export const dynamic = "force-dynamic";

const USDC_MINT_STR = DEVNET_USDC.toBase58();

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
function getKeeperStr() {
  return new PublicKey(
    process.env.NEXT_PUBLIC_KEEPER || "6knYe1WpVUfsVdQdTMyybHh5LrQDxwzjLUW4irqj9zNu",
  ).toBase58();
}

export interface RecentTrade {
  signature: string;
  wallet: string;
  action: "buy-up" | "buy-down" | "sell-up" | "sell-down";
  usdc: number;
  tokens: number;
  cadence: string;
  strike: number;
  blockTime: number;
}

export interface LeaderboardEntry {
  wallet: string;
  trades: number;
  volumeUsdc: number;
  netPnlUsdc: number;
  claims: number;
}

export interface PulseStats {
  updatedAt: number;
  totalMarkets: number;
  liveMarkets: number;
  settledMarkets: number;
  activeLiquidityUsdc: number;
  uniqueTraders: number;
  totalTrades: number;
  totalVolumeUsdc: number;
  creatorFeesUsdc: number;
  recentTrades: RecentTrade[];
  leaderboard: LeaderboardEntry[];
}

interface ParsedMarketEvent {
  signature: string;
  blockTime: number;
  wallet: string;
  kind: "swap" | "claim" | "other";
  action?: RecentTrade["action"];
  usdcDelta: number;
  volumeUsdc: number;
  tokens: number;
  cadence: string;
  strike: number;
}

/** Permanent per-signature cache: confirmed txs are immutable. */
const txEventCache = new Map<string, ParsedMarketEvent | null>();
let snapshotCache: { at: number; stats: PulseStats } | null = null;
let inflightRefresh: Promise<PulseStats> | null = null;

const SNAPSHOT_TTL_MS = 30_000;
const MAX_MARKETS_TO_SCAN = 12;
const MAX_SIGS_PER_MARKET = 15;
const MAX_NEW_TXS_PER_TICK = 16;
const SCAN_TIME_BUDGET_MS = 4_000;
const CONCURRENCY = 2;

function tokenDelta(
  tx: ParsedTransactionWithMeta,
  owner: string,
  mint: string,
): number {
  const pre = (tx.meta?.preTokenBalances ?? [])
    .filter((b) => b.owner === owner && b.mint === mint)
    .reduce((sum, b) => sum + Number(b.uiTokenAmount.uiAmount ?? 0), 0);
  const post = (tx.meta?.postTokenBalances ?? [])
    .filter((b) => b.owner === owner && b.mint === mint)
    .reduce((sum, b) => sum + Number(b.uiTokenAmount.uiAmount ?? 0), 0);
  return post - pre;
}

function classifyTx(
  sig: string,
  tx: ParsedTransactionWithMeta,
  yesMint: string,
  noMint: string,
  cadence: string,
  strike: number,
  keeperStr: string,
): ParsedMarketEvent | null {
  if (!tx.meta || tx.meta.err) return null;
  const payerKey = tx.transaction.message.accountKeys[0];
  const wallet =
    typeof payerKey === "string"
      ? payerKey
      : "pubkey" in payerKey
        ? payerKey.pubkey.toBase58()
        : "";
  if (!wallet || wallet === keeperStr) return null;

  const logs = tx.meta.logMessages ?? [];
  const isSwap = logs.some((l) => l.includes("Instruction: Swap"));
  const isClaim = logs.some((l) => l.includes("Instruction: ClaimWinnings"));
  if (!isSwap && !isClaim) return null;

  const usdcDelta = tokenDelta(tx, wallet, USDC_MINT_STR);
  const yesDelta = tokenDelta(tx, wallet, yesMint);
  const noDelta = tokenDelta(tx, wallet, noMint);
  const blockTime = tx.blockTime ?? Math.floor(Date.now() / 1000);

  if (isClaim) {
    if (usdcDelta <= 0.0001) return null;
    return {
      signature: sig,
      blockTime,
      wallet,
      kind: "claim",
      usdcDelta,
      volumeUsdc: 0,
      tokens: Math.abs(yesDelta) + Math.abs(noDelta),
      cadence,
      strike,
    };
  }

  const volumeUsdc = Math.abs(usdcDelta);
  if (volumeUsdc < 0.0001) return null;

  let action: RecentTrade["action"] | undefined;
  let tokens = 0;
  if (usdcDelta < 0 && yesDelta > 0) {
    action = "buy-up";
    tokens = yesDelta;
  } else if (usdcDelta < 0 && noDelta > 0) {
    action = "buy-down";
    tokens = noDelta;
  } else if (usdcDelta > 0 && yesDelta < 0) {
    action = "sell-up";
    tokens = Math.abs(yesDelta);
  } else if (usdcDelta > 0 && noDelta < 0) {
    action = "sell-down";
    tokens = Math.abs(noDelta);
  } else {
    return null;
  }

  return {
    signature: sig,
    blockTime,
    wallet,
    kind: "swap",
    action,
    usdcDelta,
    volumeUsdc,
    tokens,
    cadence,
    strike,
  };
}

async function computeStats(): Promise<PulseStats> {
  const deadline = Date.now() + SCAN_TIME_BUDGET_MS;
  const { conn, reader } = getRpc();
  const keeperStr = getKeeperStr();

  const ns = reader.program.account as unknown as {
    market: {
      all(f: unknown[]): Promise<{ publicKey: PublicKey; account: MarketAccount }[]>;
    };
  };
  const all = await ns.market.all([
    { dataSize: MARKET_ACCOUNT_SIZE },
    { memcmp: { offset: 8, bytes: keeperStr } },
  ]);

  const now = Math.floor(Date.now() / 1000);
  const pulseMarkets = all
    .flatMap(({ publicKey, account }) => {
      const name = decodeName(account.name as unknown as number[]);
      const meta = parseMarketName(name);
      if (!meta) return [];
      return [
        {
          pda: publicKey,
          account,
          cadence: meta.cadence,
          strike: meta.strike,
          endTs: account.endTs.toNumber(),
        },
      ];
    })
    .sort((a, b) => b.endTs - a.endTs);

  let liveMarkets = 0;
  let settledMarkets = 0;
  let activeLiquidityUsdc = 0;

  for (const m of pulseMarkets) {
    if (m.account.resolved) {
      settledMarkets++;
    } else if (now < m.endTs) {
      liveMarkets++;
      const s = marketState(m.account, now);
      if (s.lEff > 0) {
        activeLiquidityUsdc += poolValue(s.price, s.lEff) / 1e6;
      }
    }
  }

  // Scan recent signatures under a strict time budget so public devnet 429s never hang the response.
  const scanSet = pulseMarkets.slice(0, MAX_MARKETS_TO_SCAN);
  const sigQueue: Array<{
    signature: string;
    yesMint: string;
    noMint: string;
    cadence: string;
    strike: number;
  }> = [];
  const seenSigs = new Set<string>();
  let rateLimited = false;

  let mIdx = 0;
  async function sigWorker() {
    while (mIdx < scanSet.length && !rateLimited && Date.now() < deadline) {
      const m = scanSet[mIdx++];
      try {
        const sigs = await conn.getSignaturesForAddress(m.pda, { limit: MAX_SIGS_PER_MARKET });
        const yesMint = m.account.yesMint.toBase58();
        const noMint = m.account.noMint.toBase58();
        for (const s of sigs) {
          // Skip failed txs and keeper memo-resolve txs without burning a getParsedTransaction call
          if (s.err || seenSigs.has(s.signature)) continue;
          if (s.memo?.includes('"pulse":1')) continue;
          seenSigs.add(s.signature);
          sigQueue.push({
            signature: s.signature,
            yesMint,
            noMint,
            cadence: m.cadence,
            strike: m.strike,
          });
        }
      } catch {
        rateLimited = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, scanSet.length) }, sigWorker));

  // Incrementally parse uncached transactions (bounded per tick + time budget)
  const uncached = sigQueue
    .filter((item) => !txEventCache.has(item.signature))
    .slice(0, MAX_NEW_TXS_PER_TICK);
  let uIdx = 0;
  async function txWorker() {
    while (uIdx < uncached.length && !rateLimited && Date.now() < deadline) {
      const item = uncached[uIdx++];
      try {
        const tx = await conn.getParsedTransaction(item.signature, {
          maxSupportedTransactionVersion: 0,
        });
        if (!tx) continue;
        const ev = classifyTx(
          item.signature,
          tx,
          item.yesMint,
          item.noMint,
          item.cadence,
          item.strike,
          keeperStr,
        );
        txEventCache.set(item.signature, ev);
      } catch {
        rateLimited = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uncached.length) }, txWorker));

  // Aggregate across ALL permanently cached parsed events so partial ticks never lose history
  const traders = new Map<
    string,
    { trades: number; volumeUsdc: number; netPnlUsdc: number; claims: number }
  >();
  const recentTrades: RecentTrade[] = [];
  let totalTrades = 0;
  let totalVolumeUsdc = 0;

  for (const ev of txEventCache.values()) {
    if (!ev) continue;
    const row = traders.get(ev.wallet) ?? { trades: 0, volumeUsdc: 0, netPnlUsdc: 0, claims: 0 };
    row.netPnlUsdc += ev.usdcDelta;
    if (ev.kind === "swap" && ev.action) {
      row.trades += 1;
      row.volumeUsdc += ev.volumeUsdc;
      totalTrades += 1;
      totalVolumeUsdc += ev.volumeUsdc;
      recentTrades.push({
        signature: ev.signature,
        wallet: ev.wallet,
        action: ev.action,
        usdc: ev.volumeUsdc,
        tokens: ev.tokens,
        cadence: ev.cadence,
        strike: ev.strike,
        blockTime: ev.blockTime,
      });
    } else if (ev.kind === "claim") {
      row.claims += 1;
    }
    traders.set(ev.wallet, row);
  }

  recentTrades.sort((a, b) => b.blockTime - a.blockTime);

  const leaderboard: LeaderboardEntry[] = Array.from(traders.entries())
    .filter(([, v]) => v.trades > 0)
    .map(([wallet, v]) => ({
      wallet,
      trades: v.trades,
      volumeUsdc: Number(v.volumeUsdc.toFixed(2)),
      netPnlUsdc: Number(v.netPnlUsdc.toFixed(2)),
      claims: v.claims,
    }))
    .sort((a, b) => b.netPnlUsdc - a.netPnlUsdc || b.volumeUsdc - a.volumeUsdc)
    .slice(0, 10);

  const activeTraderCount = Array.from(traders.values()).filter((v) => v.trades > 0).length;

  return {
    updatedAt: Date.now(),
    totalMarkets: pulseMarkets.length,
    liveMarkets,
    settledMarkets,
    activeLiquidityUsdc: Number(activeLiquidityUsdc.toFixed(2)),
    uniqueTraders: activeTraderCount,
    totalTrades,
    totalVolumeUsdc: Number(totalVolumeUsdc.toFixed(2)),
    // pm-AMM charges 2% on the USDC leg; 50% (1% of volume) goes directly to the market creator.
    creatorFeesUsdc: Number((totalVolumeUsdc * 0.01).toFixed(2)),
    recentTrades: recentTrades.slice(0, 12),
    leaderboard,
  };
}

export async function GET() {
  if (snapshotCache && Date.now() - snapshotCache.at < SNAPSHOT_TTL_MS) {
    return Response.json(snapshotCache.stats);
  }
  const isWorkers =
    typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== "undefined";
  try {
    let stats: PulseStats;
    if (isWorkers) {
      // Workers forbids awaiting an I/O Promise created by another request.
      stats = await computeStats();
    } else {
      if (!inflightRefresh) {
        inflightRefresh = computeStats().finally(() => {
          inflightRefresh = null;
        });
      }
      stats = await inflightRefresh;
    }
    snapshotCache = { at: Date.now(), stats };
    return Response.json(stats);
  } catch (e) {
    if (snapshotCache) {
      return Response.json(snapshotCache.stats);
    }
    return Response.json(
      { error: e instanceof Error ? e.message : "stats unavailable" },
      { status: 502 },
    );
  }
}
