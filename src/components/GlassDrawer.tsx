"use client";
import { useEffect, useState } from "react";
import {
  mapAnchorError,
  solscanAccountUrl,
  solscanTxUrl,
  type PmAmmClient,
} from "@pm-amm/sdk";
import type { PulseStats } from "@/app/api/stats/route";
import { marketState } from "@/lib/pm-amm-helpers";
import { pythHermesProofUrl } from "@/lib/pulse";
import type { Position, PulseMarket, ReceiptWithSig } from "@/lib/usePulse";

export type DrawerTab = "positions" | "activity" | "protocol" | null;

const usd = (n: number, d = 2) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const shortAddr = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const hhmm = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16);

export function GlassDrawer({
  tab,
  onClose,
  liveMarkets,
  settledMarkets,
  positions,
  receipts,
  stats,
  myWallet,
  now,
  client,
  claimableCount,
  totalClaimable,
  claimingAll,
  onClaimAll,
  onSelectMarket,
  onTraded,
  onNotify,
}: {
  tab: DrawerTab;
  onClose: () => void;
  liveMarkets: PulseMarket[];
  settledMarkets: PulseMarket[];
  positions: Record<string, Position>;
  receipts: Record<string, ReceiptWithSig>;
  stats: PulseStats | null;
  myWallet: string | null;
  now: number;
  client: PmAmmClient | null;
  claimableCount: number;
  totalClaimable: number;
  claimingAll: boolean;
  onClaimAll: () => void;
  onSelectMarket: (pda: string) => void;
  onTraded: () => void;
  onNotify: (toast: { kind: "ok" | "err"; text: string; sig?: string }) => void;
}) {
  const [claimingPda, setClaimingPda] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!tab) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, onClose]);

  const openPositions = liveMarkets.filter((m) => {
    const p = positions[m.pda.toBase58()];
    return p && (p.yesRaw > 100 || p.noRaw > 100);
  });

  async function claimOne(m: PulseMarket) {
    if (!client) return;
    const key = m.pda.toBase58();
    setClaimingPda(key);
    try {
      const sig = await client.send.claimWinnings(m.pda);
      onNotify({
        kind: "ok",
        text: `Claimed SOL ${m.cadence} · ${hhmm(m.endTs)}`,
        sig,
      });
      onTraded();
    } catch (e) {
      const err = mapAnchorError(e);
      onNotify({
        kind: "err",
        text: err
          ? err.name
          : e instanceof Error
            ? e.message.split("\n")[0]
            : String(e),
      });
    } finally {
      setClaimingPda(null);
    }
  }

  return (
    <div
      aria-hidden={tab === null}
      className={`drawer-panel glass-drawer fixed left-2 top-[60px] bottom-[60px] z-30 flex w-[calc(100vw-16px)] md:top-[68px] md:bottom-3 max-w-[360px] flex-col rounded-lg md:left-[72px] ${
        tab ? "drawer-open" : "drawer-closed"
      }`}
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3.5">
        <span className="type-title text-sm font-semibold text-white">
          {tab === "positions"
            ? "Portfolio & History"
            : tab === "activity"
              ? "Live Tape & Board"
              : "Protocol & pm-AMM"}
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="pressable flex h-7 w-7 items-center justify-center rounded-md bg-white/[0.08] text-xs text-white/70 hover:bg-white/[0.15] hover:text-white"
        >
          ✕
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="thin-scroll flex-1 overflow-y-auto p-4 space-y-5">
        {tab === "positions" && (
          <>
            {claimableCount > 0 && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-emerald-400/30 bg-emerald-400/10 p-3">
                <div>
                  <div className="font-mono text-sm font-semibold text-emerald-200 tabular-nums">
                    {usd(totalClaimable)}
                  </div>
                  <div className="text-[11px] text-emerald-100/70">
                    {claimableCount} winning round
                    {claimableCount > 1 ? "s" : ""}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={claimingAll}
                  onClick={onClaimAll}
                  className="pressable rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-black disabled:opacity-50"
                >
                  {claimingAll ? "Claiming…" : "Claim all"}
                </button>
              </div>
            )}

            <div>
              <div className="type-micro mb-2 text-[10px] font-semibold uppercase text-white/40">
                Active Positions ({openPositions.length})
              </div>
              {openPositions.length === 0 ? (
                <p className="text-xs text-white/45">
                  No open positions on live rounds.
                </p>
              ) : (
                <div className="space-y-2">
                  {openPositions.map((m) => {
                    const p = positions[m.pda.toBase58()];
                    return (
                      <button
                        key={m.pda.toBase58()}
                        type="button"
                        onClick={() => {
                          onSelectMarket(m.pda.toBase58());
                          onClose();
                        }}
                        className="pressable glass-well flex w-full items-center justify-between rounded-md px-3 py-2.5 text-left hover:border-white/20"
                      >
                        <div>
                          <div className="text-xs font-semibold text-white">
                            SOL {m.cadence} &gt; {usd(m.strike)}
                          </div>
                          <div className="text-[11px] text-white/45">
                            ends {hhmm(m.endTs)} UTC
                          </div>
                        </div>
                        <div className="text-right font-mono text-xs tabular-nums">
                          {p.yesRaw > 100 && (
                            <div className="text-emerald-300">
                              {p.yes.toFixed(2)} LONG
                            </div>
                          )}
                          {p.noRaw > 100 && (
                            <div className="text-rose-300">
                              {p.no.toFixed(2)} SHORT
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div>
              <div className="type-micro mb-2 text-[10px] font-semibold uppercase text-white/40">
                Recent Settlements
              </div>
              <div className="space-y-2">
                {settledMarkets.map((m) => {
                  const k = m.pda.toBase58();
                  const s = marketState(m.account, now || m.endTs);
                  const r = receipts[k];
                  const pos = positions[k];
                  const claimable =
                    s.winner === "yes"
                      ? (pos?.yes ?? 0)
                      : s.winner === "no"
                        ? (pos?.no ?? 0)
                        : 0;
                  const claimableRaw =
                    s.winner === "yes"
                      ? (pos?.yesRaw ?? 0)
                      : s.winner === "no"
                        ? (pos?.noRaw ?? 0)
                        : 0;

                  return (
                    <div
                      key={k}
                      className="glass-well rounded-md p-3 text-xs space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-white">
                          {m.cadence} · &gt; {usd(m.strike)} · {hhmm(m.endTs)}
                        </span>
                        <span
                          className={`rounded-sm px-1.5 py-0.5 text-[10px] font-semibold ${
                            s.winner === "yes"
                              ? "bg-emerald-400/15 text-emerald-300"
                              : "bg-rose-400/15 text-rose-300"
                          }`}
                        >
                          {s.winner === "yes" ? "UP won" : "DOWN won"}
                        </span>
                      </div>
                      {r && (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-white/55 font-mono tabular-nums">
                          <span>Pyth {usd(r.price, 3)}</span>
                          <a
                            href={solscanTxUrl(r.signature, "devnet")}
                            target="_blank"
                            rel="noreferrer"
                            className="underline hover:text-white"
                          >
                            Receipt
                          </a>
                          <a
                            href={pythHermesProofUrl(r.publishTime)}
                            target="_blank"
                            rel="noreferrer"
                            className="underline hover:text-white"
                          >
                            Hermes
                          </a>
                          <a
                            href={solscanAccountUrl(k, "devnet")}
                            target="_blank"
                            rel="noreferrer"
                            className="underline hover:text-white"
                          >
                            Market
                          </a>
                        </div>
                      )}
                      {claimableRaw > 100 && (
                        <div className="flex gap-1.5 pt-1">
                          <button
                            type="button"
                            disabled={claimingPda === k}
                            onClick={() => claimOne(m)}
                            className="pressable flex-1 rounded-lg bg-white py-1.5 text-[11px] font-semibold text-black disabled:opacity-50"
                          >
                            {claimingPda === k
                              ? "Claiming…"
                              : `Claim ${usd(claimable)}`}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const txt = `Won ${usd(claimable)} calling SOL ${s.winner === "yes" ? "LONG" : "SHORT"} (${m.cadence}) on chilliperpe — Pyth settled on Solana.`;
                              navigator.clipboard?.writeText(txt).then(() => {
                                setCopiedId(k);
                                setTimeout(() => setCopiedId(null), 1500);
                              });
                            }}
                            className="pressable rounded-lg bg-white/10 px-2.5 py-1.5 text-[11px] text-white/80"
                          >
                            {copiedId === k ? "Copied" : "Share"}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}

        {tab === "activity" && (
          <>
            <div>
              <p className="mb-2 text-[11px] text-white/40">
                Player activity across the last 12 rounds · keeper excluded
              </p>
              <div className="grid grid-cols-2 gap-2">
                {[
                  {
                    label: "Volume",
                    val: stats ? usd(stats.totalVolumeUsdc) : "—",
                  },
                  {
                    label: "Trades",
                    val: stats ? String(stats.totalTrades) : "—",
                  },
                  {
                    label: "Traders",
                    val: stats ? String(stats.uniqueTraders) : "—",
                  },
                  {
                    label: "Creator Fees (1%)",
                    val: stats ? usd(stats.creatorFeesUsdc) : "—",
                    accent: true,
                  },
                  {
                    label: "Pool Depth",
                    val: stats ? usd(stats.activeLiquidityUsdc) : "—",
                  },
                  {
                    label: "Rounds settled (all time)",
                    val: stats ? String(stats.settledMarkets) : "—",
                  },
                ].map((m) => (
                  <div
                    key={m.label}
                    className="glass-well rounded-md px-3 py-2"
                  >
                    <div className="text-[10px] text-white/45">{m.label}</div>
                    <div
                      className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                        m.accent ? "text-emerald-300" : "text-white"
                      }`}
                    >
                      {m.val}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <div className="type-micro mb-2 text-[10px] font-semibold uppercase text-white/40">
                Recent On-Chain Tape
              </div>
              {!stats ? (
                <p className="text-xs text-white/45">Indexing devnet…</p>
              ) : stats.recentTrades.length === 0 ? (
                <p className="text-xs text-white/45">No player trades yet.</p>
              ) : (
                <div className="space-y-1.5 text-xs">
                  {stats.recentTrades.slice(0, 10).map((t) => (
                    <a
                      key={t.signature}
                      href={solscanTxUrl(t.signature, "devnet")}
                      target="_blank"
                      rel="noreferrer"
                      className="glass-well flex items-center justify-between rounded-md px-3 py-2 hover:border-white/20"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            t.action === "buy-up"
                              ? "bg-emerald-400/15 text-emerald-300"
                              : t.action === "buy-down"
                                ? "bg-rose-400/15 text-rose-300"
                                : "bg-amber-400/15 text-amber-200"
                          }`}
                        >
                          {t.action === "buy-up"
                            ? "LONG"
                            : t.action === "buy-down"
                              ? "SHORT"
                              : "EXIT"}
                        </span>
                        <span className="font-mono text-white/75">
                          {shortAddr(t.wallet)}
                        </span>
                      </div>
                      <span className="font-mono font-semibold text-white tabular-nums">
                        {usd(t.usdc)}
                      </span>
                    </a>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="type-micro mb-2 text-[10px] font-semibold uppercase text-white/40">
                Leaderboard (Excludes Keeper)
              </div>
              {!stats || stats.leaderboard.length === 0 ? (
                <p className="text-xs text-white/45">Trade to rank on-chain.</p>
              ) : (
                <div className="space-y-1.5 font-mono text-xs tabular-nums">
                  {stats.leaderboard.slice(0, 8).map((row, idx) => (
                    <div
                      key={row.wallet}
                      className={`glass-well flex items-center justify-between rounded-md px-3 py-2 ${
                        myWallet === row.wallet ? "border-emerald-400/35" : ""
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-white/40">{idx + 1}</span>
                        <span className="text-white/85">
                          {shortAddr(row.wallet)}
                        </span>
                        {myWallet === row.wallet && (
                          <span className="rounded bg-white/15 px-1 font-sans text-[10px] text-white">
                            you
                          </span>
                        )}
                      </div>
                      <span
                        className={
                          row.netPnlUsdc >= 0
                            ? "font-semibold text-emerald-300"
                            : "font-semibold text-rose-300"
                        }
                      >
                        {row.netPnlUsdc >= 0 ? "+" : ""}
                        {usd(row.netPnlUsdc)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {tab === "protocol" && (
          <div className="space-y-4 text-xs text-white/70">
            <div className="glass-well rounded-md p-3.5 space-y-1.5">
              <div className="font-semibold text-white">
                Why Dynamic pm-AMM?
              </div>
              <p className="leading-relaxed text-white/60">
                Liquidity decays with √(T−t) to match Brownian diffusion—giving
                uniform LVR near expiry, instant quotes from 1 LP, and mid-round
                cash-out without liquidation wicks.
              </p>
            </div>
            <div className="space-y-1.5">
              {[
                {
                  name: "Dynamic pm-AMM",
                  note: "Uniform LVR · Instant exit · 1 LP",
                  hl: true,
                },
                {
                  name: "Order Book",
                  note: "Thin depth across 100+ daily rounds",
                },
                { name: "Static LMSR / CPMM", note: "Severe LP loss at T−30s" },
                { name: "Parimutuel", note: "Odds locked & no early exit" },
              ].map((r) => (
                <div
                  key={r.name}
                  className={`rounded-md px-3 py-2.5 ${
                    r.hl
                      ? "border border-emerald-400/30 bg-emerald-400/10 text-emerald-100"
                      : "glass-well text-white/65"
                  }`}
                >
                  <div className="font-semibold">{r.name}</div>
                  <div className="mt-0.5 text-[11px] opacity-80">{r.note}</div>
                </div>
              ))}
            </div>
            <div className="glass-well rounded-md p-3.5 space-y-1 font-mono text-[11px]">
              <div className="text-white/80">
                Fee Split: 2% (1% DAO / 1% Creator)
              </div>
              <div className="text-white/50">
                Oracle: Pyth SOL/USD + Hermes Proof
              </div>
              <div className="text-white/50">
                Network: Solana Devnet (Play Money)
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
