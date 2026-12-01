import { CURRENCIES, type Currency } from "../shared/currencies";

export type Rates = {
  base: Currency;
  /** Date the rates were published (ECB reference rates update once per working day). */
  date: string;
  /** Units of each currency per 1 unit of `base` (base itself is 1). */
  rates: Record<Currency, number>;
};

const SOURCE = "https://api.frankfurter.dev/v1/latest";
const TTL_MS = 60 * 60 * 1000;
const cache = new Map<Currency, { at: number; value: Rates }>();

/**
 * Latest reference rates from Frankfurter (European Central Bank data; free, no key). Cached per isolate
 * and in Cloudflare's edge cache for an hour, since the source only changes daily. Only currency codes
 * are sent.
 */
export async function getRates(base: Currency): Promise<Rates> {
  const hit = cache.get(base);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  const symbols = CURRENCIES.filter((c) => c !== base).join(",");
  const res = await fetch(`${SOURCE}?base=${base}&symbols=${symbols}`, {
    cf: { cacheTtl: TTL_MS / 1000, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`Rates source returned ${res.status}`);
  const body = (await res.json()) as { date?: string; rates?: Record<string, number> };

  const rates = { [base]: 1 } as Record<Currency, number>;
  for (const c of CURRENCIES) {
    if (c === base) continue;
    const r = body.rates?.[c];
    if (typeof r !== "number" || !(r > 0)) throw new Error(`Rates source has no rate for ${c}`);
    rates[c] = r;
  }
  const value: Rates = { base, date: body.date ?? "", rates };
  cache.set(base, { at: Date.now(), value });
  return value;
}
