// Period selection for the timesheet. All boundaries are local midnight; weeks start on Monday.

export type PeriodKind = "day" | "week" | "month" | "custom";
export type Period = { kind: PeriodKind; from: Date; to: Date /* exclusive */ };

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const addMonths = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth() + n, 1);

/** The day, week or month containing `now`. */
export function presetPeriod(kind: Exclude<PeriodKind, "custom">, now = new Date()): Period {
  const today = startOfDay(now);
  switch (kind) {
    case "day":
      return { kind, from: today, to: addDays(today, 1) };
    case "week": {
      const monday = addDays(today, -((today.getDay() + 6) % 7));
      return { kind, from: monday, to: addDays(monday, 7) };
    }
    case "month": {
      const first = new Date(today.getFullYear(), today.getMonth(), 1);
      return { kind, from: first, to: addMonths(first, 1) };
    }
  }
}

/** The previous (-1) or next (+1) period of the same kind; a custom range moves by its own length. */
export function stepPeriod(p: Period, dir: -1 | 1): Period {
  switch (p.kind) {
    case "day":
      return { ...p, from: addDays(p.from, dir), to: addDays(p.to, dir) };
    case "week":
      return { ...p, from: addDays(p.from, 7 * dir), to: addDays(p.to, 7 * dir) };
    case "month":
      return { ...p, from: addMonths(p.from, dir), to: addMonths(p.to, dir) };
    case "custom": {
      const days = Math.round((p.to.getTime() - p.from.getTime()) / 86_400_000);
      return { ...p, from: addDays(p.from, days * dir), to: addDays(p.to, days * dir) };
    }
  }
}

/** Whether there's anything to step forward to (periods entirely in the future are empty). */
export const canStepForward = (p: Period, now = new Date()) => p.to.getTime() <= now.getTime();

/** "This week", "Last month", "Today"… relative to now; just "Week" etc. further back. */
export function periodName(p: Period, now = new Date()): string {
  if (p.kind === "custom") return "Custom range";
  const current = presetPeriod(p.kind, now);
  const previous = stepPeriod(current, -1);
  const names = {
    day: ["Today", "Yesterday", "Day"],
    week: ["This week", "Last week", "Week"],
    month: ["This month", "Last month", "Month"],
  }[p.kind];
  if (p.from.getTime() === current.from.getTime()) return names[0];
  if (p.from.getTime() === previous.from.getTime()) return names[1];
  return names[2];
}

/** `<input type="date">` value (YYYY-MM-DD) in local time. */
export const toInputDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function fromInputDate(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

const dayFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const dayYearFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

export function periodLabel(p: Period) {
  const last = addDays(p.to, -1);
  if (p.from.getTime() === last.getTime()) return dayYearFmt.format(p.from);
  const sameYear = p.from.getFullYear() === last.getFullYear();
  return `${(sameYear ? dayFmt : dayYearFmt).format(p.from)} – ${dayYearFmt.format(last)}`;
}
