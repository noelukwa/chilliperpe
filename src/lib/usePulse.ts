"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Connection, PublicKey, type ParsedAccountData } from "@solana/web3.js";
import { makeConnection } from "./rpc";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient, type MarketAccount } from "@pm-amm/sdk";
import {
  DEFAULT_ANNUALIZED_VOL,
  DEVNET_USDC,
  MARKET_ACCOUNT_SIZE,
  PROGRAM_ID,
  decodeName,
  parseMarketName,
  type PricePoint,
  type PythPrice,
  type Receipt,
} from "./pulse";
import type { OhlcCandle } from "@/app/api/price/route";
import type { PulseStats } from "@/app/api/stats/route";
import type { Fill } from "@/app/api/fills/route";

/** Browser RPC endpoint: uses same-origin `/api/rpc` proxy so OrbitFlare/Helius secrets stay server-side. */
export function getDevnetRpc(): string {
  if (process.env.NEXT_PUBLIC_DEVNET_RPC) return process.env.NEXT_PUBLIC_DEVNET_RPC;
  if (typeof window !== "undefined") return `${window.location.origin}/api/rpc`;
  return "https://api.devnet.solana.com";
}

export const KEEPER = new PublicKey(
  process.env.NEXT_PUBLIC_KEEPER || "6knYe1WpVUfsVdQdTMyybHh5LrQDxwzjLUW4irqj9zNu",
);

export interface PulseMarket {
  pda: PublicKey;
  account: MarketAccount;
  name: string;
  cadence: string;
  strike: number;
  startTs: number;
  endTs: number;
}

export interface Position {
  yes: number;
  no: number;
  /** Exact raw 6-dp integer balances from SPL token accounts (prevents float rounding on sell). */
  yesRaw: number;
  noRaw: number;
}

export type ReceiptWithSig = Receipt & { signature: string };

const visible = () => typeof document === "undefined" || document.visibilityState === "visible";

/** Live SOL/USD from Pyth + preloaded 60m history, OHLC candles & realized volatility via /api/price. */
export function useSolPrice(intervalMs = 3_000) {
  const [price, setPrice] = useState<PythPrice | null>(null);
  const [history, setHistory] = useState<PricePoint[]>([]);
  const [candles, setCandles] = useState<OhlcCandle[]>([]);
  const [annualizedVol, setAnnualizedVol] = useState<number>(DEFAULT_ANNUALIZED_VOL);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async (force = false) => {
      if (!force && !visible()) return;
      try {
        const res = await fetch("/api/price", { cache: "no-store" });
        const body = (await res.json()) as PythPrice & {
          error?: string;
          history?: PricePoint[];
          candles?: OhlcCandle[];
          annualizedVol?: number;
        };
        if (!res.ok) throw new Error(body.error ?? `price ${res.status}`);
        if (!alive) return;
        setPrice({ price: body.price, conf: body.conf, publishTime: body.publishTime });
        if (typeof body.annualizedVol === "number" && Number.isFinite(body.annualizedVol)) {
          setAnnualizedVol(body.annualizedVol);
        }
        setError(null);
        if (Array.isArray(body.history) && body.history.length > 0) {
          setHistory(body.history);
        } else {
          setHistory((h) =>
            h.length && h[h.length - 1].t === body.publishTime
              ? h
              : [...h, { t: body.publishTime, p: body.price }].slice(-240),
          );
        }
        if (Array.isArray(body.candles) && body.candles.length > 0) {
          setCandles(body.candles);
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    };
    poll(true);
    const id = setInterval(poll, intervalMs);
    const onShow = () => visible() && poll();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [intervalMs]);

  return { price, history, candles, annualizedVol, error };
}

/** Real 1-minute SOL/USD exchange candles for the chart (display only; Pyth settles). */
export function useCandles(intervalMs = 6_000) {
  const [candles, setCandles] = useState<OhlcCandle[]>([]);
  const [source, setSource] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async (force = false) => {
      if (!force && !visible()) return;
      try {
        const res = await fetch("/api/candles", { cache: "no-store" });
        const body = (await res.json()) as { source?: string; candles?: OhlcCandle[] };
        if (!alive || !Array.isArray(body.candles) || body.candles.length === 0) return;
        setCandles(body.candles);
        setSource(body.source ?? null);
      } catch {
        // keep last candles on transient errors
      }
    };
    poll(true);
    const id = setInterval(poll, intervalMs);
    const onShow = () => visible() && poll();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [intervalMs]);

  return { candles, source };
}

/** Cost basis of one side of a position, from the wallet's on-chain fills (average cost). */
export interface Lot {
  cost: number; // USDC paid for the tokens still held
  tokens: number; // tokens the fills account for
  fills: Fill[]; // buys and sells of the open position, oldest first
}
export type Book = Record<string, { yes?: Lot; no?: Lot }>;

export function buildBook(fills: Fill[]): Book {
  const book: Book = {};
  for (const f of fills) {
    const m = (book[f.market] ??= {});
    const lot = (m[f.side] ??= { cost: 0, tokens: 0, fills: [] });
    if (f.kind === "buy") {
      lot.cost += f.usdc;
      lot.tokens += f.tokens;
      lot.fills.push(f);
    } else if (f.kind === "sell") {
      const frac = lot.tokens > 0 ? Math.min(1, f.tokens / lot.tokens) : 1;
      lot.cost *= 1 - frac;
      lot.tokens = Math.max(0, lot.tokens - f.tokens);
      lot.fills.push(f);
      // Fully closed: the next buy starts a fresh position (no old entries on the chart)
      if (lot.tokens <= 1e-6) Object.assign(lot, { cost: 0, tokens: 0, fills: [] });
    } else {
      Object.assign(lot, { cost: 0, tokens: 0, fills: [] });
    }
  }
  return book;
}

/** Cost basis for `held` tokens, scaling the lot if a fill is not indexed yet. */
export function basisFor(lot: Lot | undefined, held: number): number | null {
  if (!lot || lot.tokens <= 1e-6 || held <= 0) return null;
  return lot.cost * (held / lot.tokens);
}

/**
 * The wallet's own Pulse fills. Refetched whenever `tick` changes: after every trade and on
 * the page's 15 s heartbeat, which also picks up a fresh trade the RPC had not indexed yet.
 */
export function useFills(wallet: string | null, tick: number) {
  const [fills, setFills] = useState<Fill[]>([]);
  useEffect(() => {
    if (!wallet) return;
    let alive = true;
    fetch(`/api/fills?wallet=${wallet}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { fills?: Fill[] } | null) => {
        if (alive && body?.fills) setFills(body.fills);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [wallet, tick]);
  return useMemo(() => ({ fills, book: buildBook(fills) }), [fills]);
}

/** The keeper's markets, refreshed every 15 s (public devnet RPC rate-limits). */
export function usePulseMarkets(intervalMs = 15_000) {
  const conn = useMemo(() => makeConnection(getDevnetRpc()), []);
  const reader = useMemo(() => PmAmmClient.readOnly(conn, PROGRAM_ID, DEVNET_USDC), [conn]);
  const [markets, setMarkets] = useState<PulseMarket[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const ns = reader.program.account as unknown as {
        market: {
          all(f: unknown[]): Promise<{ publicKey: PublicKey; account: MarketAccount }[]>;
        };
      };
      const all = await ns.market.all([
        { dataSize: MARKET_ACCOUNT_SIZE },
        { memcmp: { offset: 8, bytes: KEEPER.toBase58() } },
      ]);
      const list = all.flatMap(({ publicKey, account }) => {
        const name = decodeName(account.name as unknown as number[]);
        const meta = parseMarketName(name);
        if (!meta) return [];
        return [
          {
            pda: publicKey,
            account,
            name,
            cadence: meta.cadence,
            strike: meta.strike,
            startTs: account.startTs.toNumber(),
            endTs: account.endTs.toNumber(),
          },
        ];
      });
      list.sort((a, b) => a.endTs - b.endTs);
      setMarkets(list);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [reader]);

  useEffect(() => {
    load();
    const id = setInterval(() => visible() && load(), intervalMs);
    return () => clearInterval(id);
  }, [load, intervalMs]);

  return { markets, error, reload: load, connection: conn };
}

/** YES / NO token balances of `owner` in every market (batched RPC call with raw integer units). */
export function usePositions(
  connection: Connection,
  owner: PublicKey | null,
  markets: PulseMarket[] | null,
  tick: number,
) {
  const [positions, setPositions] = useState<Record<string, Position>>({});
  const key = markets?.map((m) => m.pda.toBase58()).join(",") ?? "";
  const marketsRef = useRef(markets);
  marketsRef.current = markets;

  useEffect(() => {
    const ms = marketsRef.current;
    if (!owner || !ms?.length) return;
    let alive = true;
    (async () => {
      const atas = ms.flatMap((m) => [
        getAssociatedTokenAddressSync(m.account.yesMint, owner),
        getAssociatedTokenAddressSync(m.account.noMint, owner),
      ]);
      const out: Record<string, Position> = {};
      for (let i = 0; i < atas.length; i += 100) {
        const infos = await connection.getMultipleParsedAccounts(atas.slice(i, i + 100));
        infos.value.forEach((info, j) => {
          const idx = i + j;
          const m = ms[Math.floor(idx / 2)];
          const k = m.pda.toBase58();
          const tokenAmount =
            info && "parsed" in info.data
              ? (info.data as ParsedAccountData).parsed?.info?.tokenAmount
              : null;
          const raw = tokenAmount?.amount ? Number(tokenAmount.amount) : 0;
          const ui = tokenAmount?.uiAmount != null ? Number(tokenAmount.uiAmount) : raw / 1_000_000;
          out[k] ??= { yes: 0, no: 0, yesRaw: 0, noRaw: 0 };
          if (idx % 2 === 0) {
            out[k].yes = ui;
            out[k].yesRaw = raw;
          } else {
            out[k].no = ui;
            out[k].noRaw = raw;
          }
        });
      }
      if (alive) setPositions(out);
    })().catch(() => {});
    return () => {
      alive = false;
    };
  }, [connection, owner, key, tick]);

  return positions;
}

/**
 * Fetch settlement receipts for all settled markets in ONE cached server request
 * instead of blasting dozens of browser RPC calls on page load.
 */
export function useReceipts(settledMarkets: PulseMarket[]) {
  const [receipts, setReceipts] = useState<Record<string, ReceiptWithSig>>({});
  const receiptsRef = useRef(receipts);
  receiptsRef.current = receipts;
  const key = settledMarkets.map((m) => m.pda.toBase58()).join(",");

  useEffect(() => {
    if (!key) return;
    let alive = true;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = () => {
      // Only ask for receipts still missing (devnet RPC rate-limits large batches)
      const missing = key.split(",").filter((k) => !receiptsRef.current[k]);
      if (missing.length === 0) return;
      fetch(`/api/receipts?markets=${encodeURIComponent(missing.join(","))}`, { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((body: { receipts?: Record<string, ReceiptWithSig> } | null) => {
          if (!alive) return;
          if (body?.receipts) setReceipts((prev) => ({ ...prev, ...body.receipts }));
        })
        .catch(() => {})
        .finally(() => {
          if (alive && attempt++ < 6) timer = setTimeout(load, 8_000 * attempt);
        });
    };
    load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [key]);

  return receipts;
}

/** Cached on-chain traction metrics, live trade tape, and trader leaderboard. */
export function usePulseStats(intervalMs = 30_000) {
  const [stats, setStats] = useState<PulseStats | null>(null);

  const reload = useCallback(async () => {
    try {
      const res = await fetch("/api/stats", { cache: "no-store" });
      if (!res.ok) return;
      const body = (await res.json()) as PulseStats;
      setStats(body);
    } catch {
      // keep previous stats on transient errors
    }
  }, []);

  useEffect(() => {
    reload();
    const id = setInterval(() => visible() && reload(), intervalMs);
    return () => clearInterval(id);
  }, [reload, intervalMs]);

  return { stats, reload };
}
