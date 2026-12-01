/** Currencies a user can bill in. Shared by the Worker (validation) and the SPA (picker). */
export const CURRENCIES = ["USD", "GBP", "EUR", "AUD", "CAD", "NZD", "JPY"] as const;
export type Currency = (typeof CURRENCIES)[number];
export const DEFAULT_CURRENCY: Currency = "USD";
