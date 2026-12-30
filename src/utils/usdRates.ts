import { ApiError } from "@/utils/ApiError";

// How much of each currency one US dollar buys, refreshed daily. Same source
// as the card conversion in modules/payments/paymentsLk.ts.
const RATE_URL = "https://open.er-api.com/v6/latest/USD";
const DAY_MS = 24 * 60 * 60 * 1000;
let cached: { rates: Record<string, number>; fetchedAt: number } | null = null;

export async function usdRates(): Promise<Record<string, number>> {
  if (cached && Date.now() - cached.fetchedAt < DAY_MS) return cached.rates;
  try {
    const res = await fetch(RATE_URL, { signal: AbortSignal.timeout(10_000) });
    const body = (await res.json()) as { result?: string; rates?: Record<string, number> };
    if (body.result !== "success" || !body.rates?.EUR) throw new Error(`unexpected response (${body.result})`);
    cached = { rates: body.rates, fetchedAt: Date.now() };
    return cached.rates;
  } catch (err) {
    if (cached && Date.now() - cached.fetchedAt < 7 * DAY_MS) return cached.rates;
    console.error(`Exchange rates failed: ${(err as Error).message}`);
    throw new ApiError(503, "Exchange rates are unavailable right now. Please try again in a few minutes.");
  }
}
