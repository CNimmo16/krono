// Period selection for the timesheet. All boundaries are local midnight; weeks start on Monday.

export type PeriodKind = "today" | "week" | "month" | "custom";
export type Period = { kind: PeriodKind; from: Date; to: Date /* exclusive */ };

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

export function presetPeriod(kind: Exclude<PeriodKind, "custom">, now = new Date()): Period {
  const today = startOfDay(now);
  switch (kind) {
    case "today":
      return { kind, from: today, to: addDays(today, 1) };
    case "week": {
      const monday = addDays(today, -((today.getDay() + 6) % 7));
      return { kind, from: monday, to: addDays(monday, 7) };
    }
    case "month": {
      const first = new Date(today.getFullYear(), today.getMonth(), 1);
      return { kind, from: first, to: new Date(today.getFullYear(), today.getMonth() + 1, 1) };
    }
  }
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
