// Estimated tax on self-employed earnings, UK and US. Pure functions with no I/O.
//
// Tax is worked out cumulatively over a tax year: the tax on a slice of earnings is the liability including
// the slice minus the liability before it, so allowances and bands are used once and slices add up.

import type { Currency } from "./currencies";

export const TAX_SYSTEMS = ["uk", "us"] as const;
export const UK_REGIONS = ["england", "scotland"] as const;
export const US_FILING_STATUSES = ["single", "joint", "separate", "head"] as const;
export type TaxSystem = (typeof TAX_SYSTEMS)[number];
export type UkRegion = (typeof UK_REGIONS)[number];
export type UsFilingStatus = (typeof US_FILING_STATUSES)[number];

/** Earnings in a tax year that aren't tracked in Krono. */
export type OtherIncome = { employment: number; selfEmployment: number };

export type TaxSettings = {
  system: TaxSystem;
  ukRegion: UkRegion;
  usFilingStatus: UsFilingStatus;
  /** Flat state/local income tax, in percent of profit. */
  usStateRate: number;
  /** Keyed by `taxYearKey`, e.g. "uk-2026". */
  otherIncome: Record<string, OtherIncome>;
};

export type Tax = { income: number; social: number; state: number };
export const totalTax = (t: Tax) => t.income + t.social + t.state;

// ---------- tables ----------

/** [taxable income up to, rate]; the last band is unbounded. */
type Bands = readonly (readonly [upTo: number, rate: number])[];

const bandTax = (amount: number, bands: Bands) => {
  let tax = 0;
  let from = 0;
  for (const [upTo, rate] of bands) {
    if (amount <= from) break;
    tax += (Math.min(amount, upTo) - from) * rate;
    from = upTo;
  }
  return tax;
};

type UkYear = {
  allowance: number;
  taperFrom: number;
  bands: Record<UkRegion, Bands>;
  class4: { lower: number; upper: number; main: number; additional: number };
};

// Sources: gov.uk "Income Tax rates and allowances" and "Rates and allowances: National Insurance
// contributions" (both updated 6 April 2026). Bands apply to income after the Personal Allowance.
const UK_COMMON = {
  allowance: 12_570,
  taperFrom: 100_000,
  class4: { lower: 12_570, upper: 50_270, main: 0.06, additional: 0.02 },
};
const UK_ENGLAND: Bands = [
  [37_700, 0.2],
  [125_140, 0.4],
  [Infinity, 0.45],
];
const scotland = (starter: number, basic: number): Bands => [
  [starter, 0.19],
  [basic, 0.2],
  [31_092, 0.21],
  [62_430, 0.42],
  [125_140, 0.45],
  [Infinity, 0.48],
];
const UK: Record<number, UkYear> = {
  2025: { ...UK_COMMON, bands: { england: UK_ENGLAND, scotland: scotland(2_827, 14_921) } },
  2026: { ...UK_COMMON, bands: { england: UK_ENGLAND, scotland: scotland(3_967, 16_956) } },
};

type UsYear = {
  socialSecurityBase: number;
  deduction: Record<UsFilingStatus, number>;
  bands: Record<UsFilingStatus, Bands>;
};

const US_RATES = [0.1, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37];
const us = (...upTo: number[]): Bands => US_RATES.map((rate, i) => [upTo[i] ?? Infinity, rate] as const);

// Sources: irs.gov federal brackets (2025), Rev. Proc. 2025-32 (2026), Rev. Proc. 2026-35 (2027);
// Social Security contribution and benefit base from ssa.gov.
const US: Record<number, UsYear> = {
  2025: {
    socialSecurityBase: 176_100,
    deduction: { single: 15_750, joint: 31_500, separate: 15_750, head: 23_625 },
    bands: {
      single: us(11_925, 48_475, 103_350, 197_300, 250_525, 626_350),
      joint: us(23_850, 96_950, 206_700, 394_600, 501_050, 751_600),
      separate: us(11_925, 48_475, 103_350, 197_300, 250_525, 375_800),
      head: us(17_000, 64_850, 103_350, 197_300, 250_500, 626_350),
    },
  },
  2026: {
    socialSecurityBase: 184_500,
    deduction: { single: 16_100, joint: 32_200, separate: 16_100, head: 24_150 },
    bands: {
      single: us(12_400, 50_400, 105_700, 201_775, 256_225, 640_600),
      joint: us(24_800, 100_800, 211_400, 403_550, 512_450, 768_700),
      separate: us(12_400, 50_400, 105_700, 201_775, 256_225, 384_350),
      head: us(17_700, 67_450, 105_700, 201_750, 256_200, 640_600),
    },
  },
  2027: {
    socialSecurityBase: 192_300,
    deduction: { single: 16_600, joint: 33_200, separate: 16_600, head: 24_925 },
    bands: {
      single: us(12_800, 52_025, 109_125, 208_325, 264_550, 661_375),
      joint: us(25_600, 104_050, 218_250, 416_650, 529_100, 793_650),
      separate: us(12_800, 52_025, 109_125, 208_325, 264_550, 396_825),
      head: us(18_250, 69_650, 109_100, 208_300, 264_550, 661_350),
    },
  },
};

const ADDITIONAL_MEDICARE_FROM: Record<UsFilingStatus, number> = {
  single: 200_000,
  joint: 250_000,
  separate: 125_000,
  head: 200_000,
};

// ---------- tax years ----------

export const taxCurrency = (system: TaxSystem): Currency => (system === "uk" ? "GBP" : "USD");

/** The year a date's tax year starts in (UK: 6 April, US: 1 January), in local time. */
export function taxYearOf(system: TaxSystem, d: Date): number {
  const y = d.getFullYear();
  return system === "us" || d >= taxYearStart("uk", y) ? y : y - 1;
}
export const taxYearStart = (system: TaxSystem, year: number) =>
  system === "uk" ? new Date(year, 3, 6) : new Date(year, 0, 1);
export const taxYearKey = (system: TaxSystem, year: number) => `${system}-${year}`;
export const taxYearLabel = (system: TaxSystem, year: number) =>
  system === "uk" ? `${year}/${String((year + 1) % 100).padStart(2, "0")}` : String(year);

export const knownTaxYears = (system: TaxSystem) => Object.keys(system === "uk" ? UK : US).map(Number);
/** The published year used for `year`: itself, or the nearest one we have rates for. */
export function ratesYear(system: TaxSystem, year: number): number {
  const years = knownTaxYears(system);
  return Math.min(Math.max(year, Math.min(...years)), Math.max(...years));
}

// ---------- calculation ----------

/** The year's whole liability on self-employed `profit` plus other income. */
function liability(s: TaxSettings, year: number, profit: number, other: OtherIncome): Tax {
  const se = profit + other.selfEmployment;
  const wages = other.employment;

  if (s.system === "uk") {
    const t = UK[ratesYear("uk", year)];
    const income = se + wages;
    const allowance = Math.max(0, t.allowance - Math.max(0, income - t.taperFrom) / 2);
    const { lower, upper, main, additional } = t.class4;
    return {
      income: bandTax(Math.max(0, income - allowance), t.bands[s.ukRegion]),
      social: bandTax(se, [
        [lower, 0],
        [upper, main],
        [Infinity, additional],
      ]),
      state: 0,
    };
  }

  const t = US[ratesYear("us", year)];
  const status = s.usFilingStatus;
  const netSe = se * 0.9235;
  const owesSe = netSe >= 400;
  // Wages use up the Social Security cap and the Additional Medicare threshold first.
  const socialSecurity = owesSe ? 0.124 * Math.min(netSe, Math.max(0, t.socialSecurityBase - wages)) : 0;
  const medicare = owesSe ? 0.029 * netSe : 0;
  const additionalMedicare = owesSe
    ? 0.009 * Math.max(0, netSe - Math.max(0, ADDITIONAL_MEDICARE_FROM[status] - wages))
    : 0;
  const taxable = wages + se - (socialSecurity + medicare) / 2 - t.deduction[status];
  return {
    income: bandTax(Math.max(0, taxable), t.bands[status]),
    social: socialSecurity + medicare + additionalMedicare,
    state: (se * s.usStateRate) / 100,
  };
}

/** Tax due on `amount` of profit earned after `before` in the same tax year, on top of other income. */
export function taxOnSlice(s: TaxSettings, year: number, before: number, amount: number): Tax {
  const other = s.otherIncome[taxYearKey(s.system, year)] ?? { employment: 0, selfEmployment: 0 };
  const a = liability(s, year, before, other);
  const b = liability(s, year, before + amount, other);
  return { income: b.income - a.income, social: b.social - a.social, state: b.state - a.state };
}

/**
 * Gross and tax for earnings in [from, to), given every earning (in the tax currency) from the start of
 * the first tax year the range touches. A range crossing a tax year is worked out per year.
 */
export function periodTax(
  s: TaxSettings,
  from: Date,
  to: Date,
  earnings: { at: number; amount: number }[],
): { gross: number; tax: Tax; years: number[] } {
  const result = { gross: 0, tax: { income: 0, social: 0, state: 0 }, years: [] as number[] };
  const last = taxYearOf(s.system, new Date(to.getTime() - 1));
  for (let year = taxYearOf(s.system, from); year <= last; year++) {
    const start = taxYearStart(s.system, year).getTime();
    const segFrom = Math.max(start, from.getTime());
    const segTo = Math.min(taxYearStart(s.system, year + 1).getTime(), to.getTime());
    let before = 0;
    let amount = 0;
    for (const e of earnings) {
      if (e.at >= start && e.at < segFrom) before += e.amount;
      else if (e.at >= segFrom && e.at < segTo) amount += e.amount;
    }
    const tax = taxOnSlice(s, year, before, amount);
    result.gross += amount;
    result.tax.income += tax.income;
    result.tax.social += tax.social;
    result.tax.state += tax.state;
    result.years.push(year);
  }
  return result;
}
