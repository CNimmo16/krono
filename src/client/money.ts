import { useState } from "react";
import { CURRENCIES, type Currency } from "../shared/currencies";
import type { Entry, Rates } from "./api";

/** An entry's duration; a running one counts up to `now`. */
export const entryMs = (e: Entry, now: number) =>
  (e.stoppedAt ? Date.parse(e.stoppedAt) : now) - Date.parse(e.startedAt);

/** What `ms` of work earns at an hourly rate. */
export const earned = (ms: number, rate: number | null) => (rate == null ? 0 : (ms / 3_600_000) * rate);

const formatters = new Map<string, Intl.NumberFormat>();
const formatter = (currency: string, display: "symbol" | "narrowSymbol" = "symbol") => {
  const key = `${currency}:${display}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.NumberFormat(undefined, { style: "currency", currency, currencyDisplay: display });
    formatters.set(key, f);
  }
  return f;
};

export const formatMoney = (amount: number, currency: string) => formatter(currency).format(amount);

/** The locale's symbol for a currency, disambiguated where needed (e.g. "£", "€", "A$", "US$" in en-GB). */
export const currencySymbol = (currency: string) =>
  formatter(currency)
    .formatToParts(0)
    .find((p) => p.type === "currency")?.value ?? currency;

const isCurrency = (v: unknown): v is Currency => (CURRENCIES as readonly unknown[]).includes(v);

/** A currency choice remembered in this browser (localStorage). */
export function useStoredCurrency(key: string, fallback: Currency) {
  const [value, setValue] = useState<Currency>(() => {
    const stored = localStorage.getItem(key);
    return isCurrency(stored) ? stored : fallback;
  });
  const set = (next: Currency) => {
    localStorage.setItem(key, next);
    setValue(next);
  };
  return [value, set] as const;
}

export type PeriodTotal =
  /** Everything expressed in the display currency (converted if `rates` were needed). */
  | { kind: "total"; amount: number; converted: boolean; ratesDate?: string }
  /** Mixed currencies and no rates (yet): show each currency's subtotal instead. */
  | { kind: "breakdown"; parts: { currency: Currency; amount: number }[] }
  | { kind: "none" };

/** Sums amounts that may be in different currencies into `display`, using `rates` (base = display). */
export function periodTotal(
  amounts: { currency: Currency; amount: number }[],
  display: Currency,
  rates: Rates | undefined,
): PeriodTotal {
  const byCurrency = new Map<Currency, number>();
  for (const { currency, amount } of amounts) {
    if (amount > 0) byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + amount);
  }
  if (byCurrency.size === 0) return { kind: "none" };
  const foreign = [...byCurrency.keys()].some((c) => c !== display);
  if (!foreign) return { kind: "total", amount: byCurrency.get(display)!, converted: false };
  if (!rates || rates.base !== display) {
    return { kind: "breakdown", parts: [...byCurrency].map(([currency, amount]) => ({ currency, amount })) };
  }
  let total = 0;
  for (const [currency, amount] of byCurrency) total += amount / rates.rates[currency];
  return { kind: "total", amount: total, converted: true, ratesDate: rates.date };
}
