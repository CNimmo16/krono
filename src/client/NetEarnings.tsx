import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteTaxSettingsMutation,
  getRatesOptions,
  getTaxSettingsOptions,
  getTaxSettingsQueryKey,
  getTimesheetOptions,
  putTaxSettingsMutation,
} from "./api/@tanstack/react-query.gen";
import type { OtherIncome, TaxSettings } from "./api";
import { currencySymbol, earned, entryMs, formatMoney } from "./money";
import type { Period } from "./period";
import type { Currency } from "../shared/currencies";
import {
  knownTaxYears,
  periodTax,
  ratesYear,
  taxCurrency,
  taxYearKey,
  taxYearLabel,
  taxYearOf,
  taxYearStart,
  totalTax,
  type TaxSystem,
} from "../shared/tax";

/** Stat tile: estimated earnings after tax for the period, or a prompt to set up tax rules. */
export function NetEarnings(props: { period: Period; now: number; display: Currency }) {
  const [editing, setEditing] = useState(false);
  const saved = useQuery(getTaxSettingsOptions());
  const settings = saved.data?.settings;

  return (
    <>
      <button
        type="button"
        className={`stat stat-btn ${saved.data && !settings ? "placeholder" : ""}`}
        aria-haspopup="dialog"
        disabled={!saved.data}
        onClick={() => setEditing(true)}
      >
        <span className="stat-label">Net after tax</span>
        <span className="stat-value">
          {settings ? (
            <NetAmount {...props} settings={settings} />
          ) : saved.isError ? (
            <span className="muted" title="Couldn't load your tax settings">
              —
            </span>
          ) : (
            saved.data && <span className="stat-cta">Set up tax</span>
          )}
        </span>
      </button>
      {editing && saved.data && (
        <TaxDialog settings={settings ?? null} period={props.period} onClose={() => setEditing(false)} />
      )}
    </>
  );
}

function NetAmount(props: { period: Period; now: number; display: Currency; settings: TaxSettings }) {
  const { period, now, display, settings } = props;
  const system = settings.system;
  const currency = taxCurrency(system);

  // Tax depends on everything earned earlier in the tax year, so load the whole of it. This is an ordinary
  // timesheet query, so it gets the same optimistic updates as the list.
  const from = taxYearStart(system, taxYearOf(system, period.from));
  const to = taxYearStart(system, taxYearOf(system, new Date(period.to.getTime() - 1)) + 1);
  const year = useQuery(getTimesheetOptions({ query: { from: from.toISOString(), to: to.toISOString() } }));

  const groups = year.data?.groups ?? [];
  const needsRates =
    display !== currency || groups.some((g) => g.task.rate != null && g.task.currency !== currency);
  const rates = useQuery({
    ...getRatesOptions({ query: { base: currency } }),
    enabled: needsRates,
    staleTime: 60 * 60 * 1000,
  });

  if (year.isError || (needsRates && rates.isError)) {
    const what = year.isError ? "this tax year's entries" : "exchange rates";
    return (
      <span className="muted" title={`Couldn't load ${what}`}>
        —
      </span>
    );
  }
  if (!year.data || (needsRates && !rates.data)) return <span className="muted">…</span>;

  const unitsPer = (c: Currency) => (c === currency ? 1 : rates.data!.rates[c]);
  const earnings = groups.flatMap((g) =>
    g.task.rate == null
      ? []
      : g.entries.map((e) => ({
          at: Date.parse(e.startedAt),
          amount: earned(entryMs(e, now), g.task.rate) / unitsPer(g.task.currency),
        })),
  );
  const { gross, tax, years } = periodTax(settings, period.from, period.to, earnings);
  if (gross === 0) return <span className="muted">—</span>;

  const inDisplay = (n: number) => formatMoney(n * unitsPer(display), display);
  const due = totalTax(tax);
  const parts = [
    `Income tax ${inDisplay(tax.income)}`,
    `${system === "uk" ? "National Insurance" : "Self-employment tax"} ${inDisplay(tax.social)}`,
    ...(tax.state > 0 ? [`State tax ${inDisplay(tax.state)}`] : []),
  ];
  const title = [
    `Estimated tax ${inDisplay(due)} (${((due / gross) * 100).toFixed(1)}%)`,
    ...parts,
    ...years.map((y) => {
      const used = ratesYear(system, y);
      const label = `${system.toUpperCase()} tax year ${taxYearLabel(system, y)}`;
      return used === y ? label : `${label}, using ${taxYearLabel(system, used)} rates`;
    }),
    ...(needsRates ? [`Converted at ECB reference rates from ${rates.data!.date}`] : []),
    "Click to change tax settings",
  ].join("\n");

  // Always an estimate, so always "≈".
  return <span title={title}>≈ {inDisplay(gross - due)}</span>;
}

// ---------- settings dialog ----------

const DEFAULTS: TaxSettings = {
  system: "uk",
  ukRegion: "england",
  usFilingStatus: "single",
  usStateRate: 0,
  otherIncome: {},
};

/** "£12,500.50" → 12500.5; blank → 0; null if it isn't a non-negative number. */
function parseAmount(text: string): number | null {
  const t = text.replace(/[£$,\s]/g, "");
  if (t === "") return 0;
  return /^\d*\.?\d+$|^\d+\.$/.test(t) ? Number(t) : null;
}

type IncomeText = { employment: string; selfEmployment: string };
const toText = (o?: OtherIncome): IncomeText => ({
  employment: o?.employment ? String(o.employment) : "",
  selfEmployment: o?.selfEmployment ? String(o.selfEmployment) : "",
});

function TaxDialog(props: { settings: TaxSettings | null; period: Period; onClose: () => void }) {
  const qc = useQueryClient();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);

  const [form, setForm] = useState<TaxSettings>(props.settings ?? DEFAULTS);
  const [stateRate, setStateRate] = useState(form.usStateRate ? String(form.usStateRate) : "");
  // Other income as typed, per tax year; years that haven't been touched fall back to what's saved.
  const [income, setIncome] = useState<Record<string, IncomeText>>({});
  const [years, setYears] = useState<Partial<Record<TaxSystem, number>>>({});
  const [invalid, setInvalid] = useState<string | null>(null);

  const { system } = form;
  const symbol = currencySymbol(taxCurrency(system));
  const viewedYear = taxYearOf(system, props.period.from);
  const year = years[system] ?? viewedYear;
  const yearOptions = useMemo(
    () =>
      [...new Set([...knownTaxYears(system), viewedYear, taxYearOf(system, new Date())])].sort(
        (a, b) => b - a,
      ),
    [system, viewedYear],
  );
  const key = taxYearKey(system, year);
  const text = income[key] ?? toText(form.otherIncome[key]);
  const setText = (patch: Partial<IncomeText>) => setIncome({ ...income, [key]: { ...text, ...patch } });

  const done = (settings: TaxSettings | null) => {
    qc.setQueryData(getTaxSettingsQueryKey(), { settings });
    props.onClose();
  };
  const save = useMutation({ ...putTaxSettingsMutation(), onSuccess: (r) => done(r.settings) });
  const clear = useMutation({ ...deleteTaxSettingsMutation(), onSuccess: () => done(null) });
  const error = invalid ?? (save.error || clear.error ? "Couldn't save your tax settings. Try again." : null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const otherIncome = { ...form.otherIncome };
    for (const [k, t] of Object.entries(income)) {
      const employment = parseAmount(t.employment);
      const selfEmployment = parseAmount(t.selfEmployment);
      if (employment == null || selfEmployment == null) {
        const [sys, y] = k.split("-");
        const label = taxYearLabel(sys as TaxSystem, Number(y));
        return setInvalid(`Enter other income for ${label} as numbers, like 12500`);
      }
      if (employment || selfEmployment) otherIncome[k] = { employment, selfEmployment };
      else delete otherIncome[k];
    }
    const usStateRate = parseAmount(stateRate);
    if (usStateRate == null || usStateRate > 50)
      return setInvalid("Enter the state tax rate as a percentage from 0 to 50");
    setInvalid(null);
    save.mutate({ body: { ...form, usStateRate, otherIncome } });
  };

  return (
    <dialog ref={dialog} className="tax-dialog" aria-labelledby="tax-title" onClose={props.onClose}>
      <form onSubmit={submit}>
        <h2 id="tax-title">Tax settings</h2>

        <label className="field">
          Tax system
          <select value={system} onChange={(e) => setForm({ ...form, system: e.target.value as TaxSystem })}>
            <option value="uk">United Kingdom</option>
            <option value="us">United States</option>
          </select>
        </label>

        {system === "uk" ? (
          <label className="field">
            Where you live
            <select
              value={form.ukRegion}
              onChange={(e) => setForm({ ...form, ukRegion: e.target.value as TaxSettings["ukRegion"] })}
            >
              <option value="england">England, Wales or Northern Ireland</option>
              <option value="scotland">Scotland</option>
            </select>
          </label>
        ) : (
          <>
            <label className="field">
              Filing status
              <select
                value={form.usFilingStatus}
                onChange={(e) =>
                  setForm({ ...form, usFilingStatus: e.target.value as TaxSettings["usFilingStatus"] })
                }
              >
                <option value="single">Single</option>
                <option value="joint">Married filing jointly</option>
                <option value="separate">Married filing separately</option>
                <option value="head">Head of household</option>
              </select>
            </label>
            <label className="field">
              State and local income tax (%)
              <input
                inputMode="decimal"
                placeholder="0"
                value={stateRate}
                onChange={(e) => setStateRate(e.target.value)}
              />
            </label>
          </>
        )}

        <fieldset>
          <legend>Earnings outside Krono</legend>
          <label className="field">
            Tax year
            <select value={year} onChange={(e) => setYears({ ...years, [system]: Number(e.target.value) })}>
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {taxYearLabel(system, y)}
                </option>
              ))}
            </select>
          </label>
          <div className="field-row">
            <label className="field">
              Employment, before tax ({symbol})
              <input
                inputMode="decimal"
                placeholder="0"
                value={text.employment}
                onChange={(e) => setText({ employment: e.target.value })}
              />
            </label>
            <label className="field">
              Self-employed profit ({symbol})
              <input
                inputMode="decimal"
                placeholder="0"
                value={text.selfEmployment}
                onChange={(e) => setText({ selfEmployment: e.target.value })}
              />
            </label>
          </div>
        </fieldset>

        <p className="tax-note">
          An estimate that treats Krono earnings as self-employed profit, taxed on top of the earnings above
          and anything tracked earlier in the tax year.{" "}
          {system === "uk"
            ? "Covers Income Tax and Class 4 National Insurance. Leaves out expenses, pensions, student loans and other reliefs."
            : "Covers federal income tax with the standard deduction, and self-employment tax. Leaves out expenses, credits and the 20% business income (QBI) deduction, so it may overstate tax."}
        </p>

        {error && <p className="error">{error}</p>}

        <div className="dialog-actions">
          {props.settings && (
            <button
              type="button"
              className="link"
              disabled={clear.isPending}
              onClick={() => confirm("Remove your tax settings?") && clear.mutate({})}
            >
              Remove tax settings
            </button>
          )}
          <span className="spacer" />
          <button type="button" className="btn secondary" onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button type="submit" className="btn start" disabled={save.isPending}>
            Save
          </button>
        </div>
      </form>
    </dialog>
  );
}
