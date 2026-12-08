export const dynamic = "force-dynamic";

/**
 * Same-origin Solana devnet JSON-RPC proxy so OrbitFlare / Helius API keys live
 * strictly in Cloudflare Worker secrets (`DEVNET_RPC`) and never leak to the browser.
 */
const ALLOWED_METHODS = new Set([
  "getAccountInfo",
  "getMultipleAccounts",
  "getProgramAccounts",
  "getBalance",
  "getTokenAccountBalance",
  "getTokenAccountsByOwner",
  "getLatestBlockhash",
  "getRecentBlockhash",
  "getBlockHeight",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getTransaction",
  "sendTransaction",
  "simulateTransaction",
  "getFeeForMessage",
  "getMinimumBalanceForRentExemption",
  "getSlot",
  "getEpochInfo",
  "getVersion",
]);

function isAllowedPayload(parsed: unknown): boolean {
  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0 || items.length > 25) return false;
  return items.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as { method?: unknown }).method === "string" &&
      ALLOWED_METHODS.has((item as { method: string }).method),
  );
}

export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin) {
    const reqOrigin = new URL(req.url).origin;
    if (origin !== reqOrigin) {
      return Response.json({ error: "origin not allowed" }, { status: 403 });
    }
  }

  let bodyText: string;
  let parsed: unknown;
  try {
    bodyText = await req.text();
    if (bodyText.length > 256_000) {
      return Response.json({ error: "payload too large" }, { status: 413 });
    }
    parsed = JSON.parse(bodyText);
  } catch {
    return Response.json({ error: "invalid JSON-RPC body" }, { status: 400 });
  }

  if (!isAllowedPayload(parsed)) {
    return Response.json({ error: "JSON-RPC method not allowed" }, { status: 403 });
  }

  const upstream =
    process.env.DEVNET_RPC || "https://solana-devnet.api.onfinality.io/public";

  try {
    const res = await fetch(upstream, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bodyText,
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
    const text = await res.text();
    return new Response(text, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") || "application/json",
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    return Response.json(
      { error: e instanceof Error ? e.message : "RPC upstream error" },
      { status: 502 },
    );
  }
}
