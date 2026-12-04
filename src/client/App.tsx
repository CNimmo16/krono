import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRatesOptions, getTimesheetOptions, listTasksOptions } from "./api/@tanstack/react-query.gen";
import {
  currencySymbol,
  earned,
  entryMs,
  formatMoney,
  periodTotal,
  useStoredCurrency,
  type PeriodTotal,
} from "./money";
import { NetEarnings } from "./NetEarnings";
import { isTemp, useTimesheetMutations } from "./optimistic";
import type { Entry, RunningEntry, Task, TaskGroup } from "./api";
import { authClient } from "./auth";
import { AuthScreen } from "./AuthScreen";
import { CURRENCIES, DEFAULT_CURRENCY, type Currency } from "../shared/currencies";
import {
  addDays,
  canStepForward,
  fromInputDate,
  periodLabel,
  periodName,
  presetPeriod,
  stepPeriod,
  toInputDate,
  type Period,
  type PeriodKind,
} from "./period";

// ---------- formatting helpers ----------

function formatDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

const groupMs = (g: TaskGroup, now: number) => g.entries.reduce((s, e) => s + entryMs(e, now), 0);

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" });

function parseRate(value: string): number | null {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

// ---------- app ----------

export function App() {
  const session = authClient.useSession();
  if (session.isPending) return null;
  if (!session.data) return <AuthScreen />;
  return <Tracker key={session.data.user.id} email={session.data.user.email} />;
}

function Tracker({ email }: { email: string }) {
  const qc = useQueryClient();
  const [period, setPeriod] = useState<Period>(() => presetPeriod("week"));
  const timesheet = useQuery({
    ...getTimesheetOptions({
      query: { from: period.from.toISOString(), to: period.to.toISOString() },
    }),
    placeholderData: (prev) => prev,
  });
  const tasks = useQuery(listTasksOptions());

  // All of these update the cache optimistically; see optimistic.ts.
  const { start, stop, updateEntry, remove, updateTask } = useTimesheetMutations();

  const running = timesheet.data?.running ?? null;
  const groups = timesheet.data?.groups ?? [];
  const now = useNow(!!running);
  // Both remembered in this browser: the currency period totals are shown in, and the one new tasks start in
  // (whatever was last chosen on a task).
  const [displayCurrency, setDisplayCurrency] = useStoredCurrency("currency", DEFAULT_CURRENCY);
  const [lastTaskCurrency, setLastTaskCurrency] = useStoredCurrency("lastTaskCurrency", displayCurrency);

  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const toggle = (id: number) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const totalMs = groups.reduce((s, g) => s + groupMs(g, now), 0);
  const amounts = groups.map((g) => ({
    currency: g.task.currency,
    amount: earned(groupMs(g, now), g.task.rate),
  }));
  const needsRates = amounts.some((a) => a.amount > 0 && a.currency !== displayCurrency);
  const rates = useQuery({
    ...getRatesOptions({ query: { base: displayCurrency } }),
    enabled: needsRates,
    staleTime: 60 * 60 * 1000,
  });
  const total = periodTotal(amounts, displayCurrency, rates.data);
  // A group is "running" only if the running entry itself falls inside the selected period.
  const hasRunning = (g: TaskGroup) => !!running && g.entries.some((e) => e.id === running.entry.id);
  const runningShown = groups.some(hasRunning);
  // Only while a start is in flight: the new entry has a temporary id that can't be stopped or edited yet.
  const busy = start.isPending;

  // Show a running timer in the tab title, e.g. "▶ 00:12:34 · Website redesign — Krono", so it's visible
  // from other tabs.
  const titleText = running
    ? `▶ ${formatDuration(now - Date.parse(running.entry.startedAt))} · ${running.task.name || "(no description)"} — Krono`
    : "Krono";
  useEffect(() => {
    document.title = titleText;
  }, [titleText]);
  useEffect(() => () => void (document.title = "Krono"), []);

  const error =
    timesheet.error ?? start.error ?? stop.error ?? updateTask.error ?? updateEntry.error ?? remove.error;

  return (
    <div className="page">
      <header className="topnav">
        <img className="logo" src="/logo.svg" alt="Krono" />
        <div className="user">
          <label className="currency" title="Currency for period totals (converted at current rates)">
            Totals in
            <select value={displayCurrency} onChange={(e) => setDisplayCurrency(e.target.value as Currency)}>
              {CURRENCIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <span className="user-email">{email}</span>
          <button
            className="link"
            title={`Signed in as ${email}`}
            onClick={async () => {
              await authClient.signOut();
              qc.clear();
            }}
          >
            Sign out
          </button>
        </div>
      </header>

      <main>
        <StartBar
          running={running}
          busy={busy}
          tasks={tasks.data ?? []}
          onStart={(name) => start.mutate({ body: { name, currency: lastTaskCurrency } })}
        />

        <PeriodHeader period={period} onChange={setPeriod}>
          <div className="stat">
            <span className="stat-label">Time tracked</span>
            <span className="stat-value">{formatDuration(totalMs)}</span>
          </div>
          <div className="stat">
            <span className="stat-label">Earned</span>
            <span className="stat-value">
              <TotalAmount total={total} display={displayCurrency} ratesFailed={rates.isError} />
            </span>
          </div>
          <NetEarnings period={period} now={now} display={displayCurrency} />
        </PeriodHeader>

        {error && <p className="error">Something went wrong: {String((error as any)?.error ?? error)}</p>}

        {running && !runningShown && (
          <RunningElsewhere
            running={running}
            now={now}
            busy={busy}
            onStop={() => stop.mutate({ path: { id: running.entry.id } })}
          />
        )}

        {timesheet.isPending && <p className="muted">Loading…</p>}
        {!timesheet.isPending && groups.length === 0 && (
          <p className="empty">No time tracked in this period.</p>
        )}

        {groups.length > 0 && (
          <section className="task-list" aria-label="Tasks in this period">
            <div className="cols list-header" aria-hidden="true">
              <span className="c-task">Task</span>
              <span className="c-rate">Rate</span>
              <span className="c-amount">Amount</span>
              <span className="c-time">Time</span>
              <span className="c-action" />
            </div>
            {groups.map((g) => (
              <Group
                key={g.task.id}
                group={g}
                runningEntryId={hasRunning(g) ? running!.entry.id : null}
                now={now}
                busy={busy}
                expanded={!collapsed.has(g.task.id)}
                onToggle={() => toggle(g.task.id)}
                onRate={(rate) => updateTask.mutate({ path: { id: g.task.id }, body: { rate } })}
                onCurrency={(currency) => {
                  setLastTaskCurrency(currency);
                  updateTask.mutate({ path: { id: g.task.id }, body: { currency } });
                }}
                onRename={(name) => updateTask.mutate({ path: { id: g.task.id }, body: { name } })}
                onPlay={() => start.mutate({ body: { taskId: g.task.id } })}
                onStop={(id) => stop.mutate({ path: { id } })}
                onDelete={(id) => remove.mutate({ path: { id } })}
                onUpdateEntry={(id, body) => updateEntry.mutate({ path: { id }, body })}
              />
            ))}
          </section>
        )}
      </main>
    </div>
  );
}

// ---------- period total ----------

function TotalAmount(props: { total: PeriodTotal; display: Currency; ratesFailed: boolean }) {
  const { total } = props;
  if (total.kind === "none") return <span className="muted">—</span>;
  if (total.kind === "breakdown") {
    // Mixed currencies without rates: show each subtotal rather than a wrong sum.
    return (
      <span
        className="breakdown"
        title={
          props.ratesFailed
            ? "Exchange rates are unavailable, so totals aren't converted"
            : "Loading exchange rates…"
        }
      >
        {total.parts.map((p) => formatMoney(p.amount, p.currency)).join(" + ")}
      </span>
    );
  }
  return (
    <span
      title={
        total.converted
          ? `Converted to ${props.display} at ECB reference rates from ${total.ratesDate}`
          : undefined
      }
    >
      {total.converted ? "≈ " : ""}
      {formatMoney(total.amount, props.display)}
    </span>
  );
}

// ---------- start bar ----------

const MAX_SUGGESTIONS = 8;

function StartBar(props: {
  running: RunningEntry | null;
  busy: boolean;
  tasks: Task[];
  onStart: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const blocked = !!props.running;

  // Existing tasks (most recent first) whose name contains what's typed; an exact match adds nothing.
  const query = name.trim().toLowerCase();
  const suggestions = props.tasks
    .filter((t) => t.name && t.name.toLowerCase().includes(query) && t.name.toLowerCase() !== query)
    .slice(0, MAX_SUGGESTIONS);
  const showList = open && suggestions.length > 0;

  const choose = (t: Task) => {
    setName(t.name);
    setOpen(false);
    setActive(-1);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (blocked || props.busy) return;
    setOpen(false);
    props.onStart(name);
    setName("");
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!showList) return setOpen(true);
      const step = e.key === "ArrowDown" ? 1 : -1;
      // Cycle through -1 (nothing highlighted) and 0..n-1.
      const n = suggestions.length + 1;
      setActive((i) => ((i + 1 + step + n) % n) - 1);
    } else if (e.key === "Enter" && showList && active >= 0 && active < suggestions.length) {
      e.preventDefault(); // pick the highlighted suggestion instead of submitting
      choose(suggestions[active]);
    } else if (e.key === "Escape" && showList) {
      e.preventDefault();
      setOpen(false);
      setActive(-1);
    }
  };

  return (
    <form className="timer" onSubmit={submit}>
      <div className="combo">
        <input
          className="timer-desc"
          placeholder="What are you working on?"
          role="combobox"
          aria-expanded={showList}
          aria-controls="task-suggestions"
          aria-autocomplete="list"
          aria-activedescendant={showList && active >= 0 ? `task-suggestion-${active}` : undefined}
          autoComplete="off"
          value={name}
          autoFocus
          onChange={(e) => {
            setName(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          // Not on focus: the field autofocuses on load, and an open list would cover the period controls.
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        {showList && (
          <ul className="suggestions" id="task-suggestions" role="listbox">
            {suggestions.map((t, i) => (
              <li
                key={t.id}
                id={`task-suggestion-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? "active" : ""}
                // mousedown (not click) so it fires before the input's blur closes the list
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(t);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span>{t.name}</span>
                {t.rate != null && <span className="muted">{formatMoney(t.rate, t.currency)}/h</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
      {/* Disabled buttons swallow hover events, so the tooltip lives on a focusable wrapper. */}
      <span
        className={`tooltip-wrap ${blocked ? "has-tooltip" : ""}`}
        tabIndex={blocked ? 0 : undefined}
        aria-describedby={blocked ? "start-blocked-tip" : undefined}
      >
        <button type="submit" className="btn start" disabled={blocked || props.busy}>
          Start
        </button>
        {blocked && (
          <span role="tooltip" id="start-blocked-tip" className="tooltip">
            Stop the current task (“{props.running!.task.name || "no description"}”) before starting a new one
          </span>
        )}
      </span>
    </form>
  );
}

// ---------- period header ----------

/** A small chevron that renders the same size in every font (unlike "▾"). */
function ChevronDown() {
  return (
    <svg className="caret" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M4 6l4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

const PERIOD_KINDS: { kind: PeriodKind; label: string }[] = [
  { kind: "day", label: "Day" },
  { kind: "week", label: "Week" },
  { kind: "month", label: "Month" },
  { kind: "custom", label: "Custom range" },
];

/** The selected period as the page title, with a kind menu and previous/next arrows; stats sit on the right. */
function PeriodHeader(props: { period: Period; onChange: (p: Period) => void; children: React.ReactNode }) {
  const { period, onChange } = props;
  const lastDay = addDays(period.to, -1);
  // The day/week/month containing today, for the "Back to this week" shortcut.
  const current = period.kind === "custom" ? null : presetPeriod(period.kind);

  const pickKind = (kind: PeriodKind) =>
    // Custom starts from whatever range is showing, so it can be adjusted from there.
    onChange(kind === "custom" ? { ...period, kind } : presetPeriod(kind));

  const setCustom = (which: "from" | "to", value: string) => {
    const d = fromInputDate(value);
    if (!d) return;
    // Keep the range valid by moving the other end if the two cross.
    let from = which === "from" ? d : period.from;
    let last = which === "to" ? d : lastDay;
    if (from > last) [from, last] = which === "from" ? [from, from] : [last, last];
    onChange({ kind: "custom", from, to: addDays(last, 1) });
  };

  return (
    <section className="period-header">
      <div className="period-main">
        <div className="period-nav">
          <button
            className="nav-btn"
            aria-label="Previous period"
            onClick={() => onChange(stepPeriod(period, -1))}
          >
            ‹
          </button>
          {/* The visible name is a label for a transparent native <select> laid over it. */}
          <span className="period-kind">
            <span aria-hidden="true">
              {periodName(period)} <ChevronDown />
            </span>
            <select
              aria-label="Period"
              value={period.kind}
              onChange={(e) => pickKind(e.target.value as PeriodKind)}
            >
              {PERIOD_KINDS.map(({ kind, label }) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
          </span>
          <button
            className="nav-btn"
            aria-label="Next period"
            disabled={!canStepForward(period)}
            onClick={() => onChange(stepPeriod(period, 1))}
          >
            ›
          </button>
          {current && canStepForward(period) && (
            <button className="link today-link" onClick={() => onChange(current)}>
              Back to {periodName(current).toLowerCase()}
            </button>
          )}
        </div>
        <h1 className="period-title">{periodLabel(period)}</h1>
        {period.kind === "custom" && (
          <div className="custom-range">
            <input
              type="date"
              aria-label="From"
              value={toInputDate(period.from)}
              onChange={(e) => setCustom("from", e.target.value)}
            />
            <span className="muted">to</span>
            <input
              type="date"
              aria-label="To"
              value={toInputDate(lastDay)}
              onChange={(e) => setCustom("to", e.target.value)}
            />
          </div>
        )}
      </div>
      <div className="stats">{props.children}</div>
    </section>
  );
}

// ---------- groups ----------

function RateInput(props: {
  rate: number | null;
  currency: Currency;
  onCommit: (r: number | null) => void;
  onCurrency: (c: Currency) => void;
}) {
  const { rate, onCommit } = props;
  const [value, setValue] = useState(rate?.toString() ?? "");
  useEffect(() => setValue(rate?.toString() ?? ""), [rate]);
  return (
    // A div, not a <label>: it holds two controls (currency select and rate input). Clicking its empty
    // space still focuses the rate.
    <div
      className="rate-input small"
      title="Hourly rate for this task"
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.querySelector("input")?.focus()}
    >
      {/* The visible symbol is a label for a transparent native <select> laid over it. */}
      <span className="rate-currency" title="Currency for this task">
        <span aria-hidden="true">{currencySymbol(props.currency)}</span>
        <select
          aria-label="Currency for this task"
          value={props.currency}
          onChange={(e) => props.onCurrency(e.target.value as Currency)}
        >
          {CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {c} ({currencySymbol(c)})
            </option>
          ))}
        </select>
      </span>
      <input
        inputMode="decimal"
        aria-label="Hourly rate"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => parseRate(value) !== rate && onCommit(parseRate(value))}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
      <span>/h</span>
    </div>
  );
}

function GroupName({ name, onRename }: { name: string; onRename: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);

  if (!editing) {
    return (
      <button
        className="group-name"
        title="Click to rename"
        aria-label={`${name || "(no description)"}, click to rename`}
        onClick={(e) => {
          e.stopPropagation();
          setValue(name);
          setEditing(true);
        }}
      >
        {name || <em className="muted">(no description)</em>}
      </button>
    );
  }

  const commit = () => {
    setEditing(false);
    if (value.trim() !== name) onRename(value);
  };
  return (
    <input
      className="group-name-input"
      aria-label="Task name"
      value={value}
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          setValue(name);
          setEditing(false);
        }
      }}
    />
  );
}

// ---------- editable entry times ----------

/** Parses "9:05", "09:05", "0905" or "905" into hours and minutes. */
function parseHHMM(text: string): { h: number; m: number } | null {
  const match = /^(\d{1,2}):?(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  return h < 24 && m < 60 ? { h, m } : null;
}

type TimeEdit = { at: Date } | { error: string };

/** New start: same calendar day as the current start. */
function editStart(e: Entry, text: string, now: number): TimeEdit {
  const t = parseHHMM(text);
  if (!t) return { error: "Use HH:MM, e.g. 09:30" };
  const s = new Date(e.startedAt);
  const at = new Date(s.getFullYear(), s.getMonth(), s.getDate(), t.h, t.m);
  const end = e.stoppedAt ? Date.parse(e.stoppedAt) : now;
  if (at.getTime() > now) return { error: "Start can't be in the future" };
  if (at.getTime() >= end) return { error: "Start must be before the end" };
  return { at };
}

const MAX_OVERNIGHT_MS = 12 * 3_600_000;

/**
 * New end: on the start's day. A time before the start is read as the next morning only when that makes a
 * plausible overnight entry (e.g. 23:00 → 01:00); otherwise it's almost certainly a typo.
 */
function editEnd(e: Entry, text: string, now: number): TimeEdit {
  const t = parseHHMM(text);
  if (!t) return { error: "Use HH:MM, e.g. 17:45" };
  const s = new Date(e.startedAt);
  let at = new Date(s.getFullYear(), s.getMonth(), s.getDate(), t.h, t.m);
  if (at.getTime() <= s.getTime()) {
    at = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 1, t.h, t.m);
    if (at.getTime() - s.getTime() >= MAX_OVERNIGHT_MS) return { error: "End must be after the start" };
  }
  if (at.getTime() > now) return { error: "End can't be in the future" };
  return { at };
}

/** A time that turns into a text box when clicked. `onCommit` returns an error message to keep editing. */
const SAVING = "Still saving — try again in a moment";

/** Moves an entry to another day, keeping its times of day and duration. */
function moveToDate(
  e: Entry,
  date: Date,
  now: number,
): { body: { startedAt: string; stoppedAt?: string } } | { error: string } {
  const s = new Date(e.startedAt);
  const start = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    s.getHours(),
    s.getMinutes(),
    s.getSeconds(),
    s.getMilliseconds(),
  );
  if (start.getTime() > now) return { error: "Can't be in the future" };
  if (!e.stoppedAt) return { body: { startedAt: start.toISOString() } };
  const stop = new Date(start.getTime() + (Date.parse(e.stoppedAt) - s.getTime()));
  if (stop.getTime() > now) return { error: "That would end in the future" };
  return { body: { startedAt: start.toISOString(), stoppedAt: stop.toISOString() } };
}

/** A date that opens a native date picker when clicked. `onCommit` returns an error message, or null. */
function DateField(props: { value: Date; onCommit: (date: Date) => string | null }) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const typing = useRef(false);
  const current = toInputDate(props.value);

  useEffect(() => {
    if (!editing) return;
    input.current?.focus();
    try {
      input.current?.showPicker(); // open the calendar straight away where supported
    } catch {
      /* needs a user gesture in some browsers; the field is still focused for typing */
    }
  }, [editing]);

  if (!editing) {
    return (
      <button
        className="entry-date date-field"
        title="Click to change the date"
        aria-label={`date ${dateFmt.format(props.value)}, click to change`}
        onClick={() => {
          typing.current = false;
          setError(null);
          setEditing(true);
        }}
      >
        {dateFmt.format(props.value)}
      </button>
    );
  }

  const close = () => {
    setEditing(false);
    setError(null);
  };
  /** Saves the input's current date if it's complete and changed; otherwise just closes. */
  const commit = (value: string) => {
    const picked = fromInputDate(value);
    if (!picked || value === current) return close();
    const err = props.onCommit(picked);
    if (err) setError(err);
    else close();
  };

  return (
    <span className="entry-date date-edit">
      <input
        ref={input}
        type="date"
        className={`date-input ${error ? "invalid" : ""}`}
        aria-label="date"
        aria-invalid={!!error}
        defaultValue={current}
        max={toInputDate(new Date())}
        onKeyDown={(ev) => {
          if (ev.key === "Escape") return close();
          if (ev.key === "Enter") return commit(ev.currentTarget.value);
          // Typing changes one segment at a time (each firing a change), so wait for Enter or blur.
          if (ev.key !== "Tab") typing.current = true;
        }}
        onChange={(ev) => {
          setError(null);
          // A date picked from the calendar (no typing) saves at once.
          if (!typing.current) commit(ev.target.value);
        }}
        onBlur={(ev) => (typing.current ? commit(ev.currentTarget.value) : close())}
      />
      {error && (
        <span role="alert" className="time-error">
          {error}
        </span>
      )}
    </span>
  );
}

/** "1745" → "17:45": four digits typed (or pasted) without a colon get one inserted. */
const withColon = (v: string) => (/^\d{4}$/.test(v) ? `${v.slice(0, 2)}:${v.slice(2)}` : v);

function TimeField(props: { label: string; value: Date; onCommit: (text: string) => string | null }) {
  const shown = timeFmt.format(props.value);
  const hhmm = `${String(props.value.getHours()).padStart(2, "0")}:${String(props.value.getMinutes()).padStart(2, "0")}`;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(hhmm);
  const [error, setError] = useState<string | null>(null);
  // Enter/Escape unmount the input, and some browsers then fire a blur; this stops it saving a second time
  // (or saving a value the user just cancelled).
  const finished = useRef(false);

  if (!editing) {
    return (
      <button
        className="time-field"
        title={`Click to edit ${props.label}`}
        aria-label={`${props.label} ${shown}, click to edit`}
        onClick={() => {
          finished.current = false;
          setText(hhmm);
          setError(null);
          setEditing(true);
        }}
      >
        {shown}
      </button>
    );
  }

  const cancel = () => {
    finished.current = true;
    setEditing(false);
    setError(null);
  };
  const commit = () => {
    if (finished.current) return;
    if (text.trim() === hhmm) return cancel();
    const err = props.onCommit(text);
    if (err) setError(err);
    else cancel();
  };

  return (
    <span className="time-edit">
      <input
        className={`time-input ${error ? "invalid" : ""}`}
        aria-label={props.label}
        aria-invalid={!!error}
        value={text}
        autoFocus
        inputMode="numeric"
        maxLength={5}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setText(withColon(e.target.value));
          setError(null);
        }}
        // Clicking away saves a valid change; an invalid one stays open with its error (Escape reverts).
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
          if (e.key === "Escape") cancel();
        }}
      />
      {error && (
        <span role="alert" className="time-error">
          {error}
        </span>
      )}
    </span>
  );
}

function Group(props: {
  group: TaskGroup;
  runningEntryId: number | null;
  now: number;
  busy: boolean;
  expanded: boolean;
  onToggle: () => void;
  onRate: (rate: number | null) => void;
  onCurrency: (currency: Currency) => void;
  onRename: (name: string) => void;
  onPlay: () => void;
  onStop: (entryId: number) => void;
  onDelete: (entryId: number) => void;
  onUpdateEntry: (entryId: number, body: { startedAt?: string; stoppedAt?: string }) => void;
}) {
  const { task, entries } = props.group;
  const isRunning = props.runningEntryId != null;
  const total = groupMs(props.group, props.now);

  return (
    <section className={`group ${isRunning ? "is-running" : ""}`}>
      <header className="group-head cols">
        {/* Clicking the row toggles it; clicking the name itself edits it. */}
        <div className="group-toggle c-task" onClick={props.onToggle}>
          <button
            className="chevron"
            aria-expanded={props.expanded}
            aria-label={props.expanded ? "Collapse" : "Expand"}
            onClick={(e) => {
              e.stopPropagation();
              props.onToggle();
            }}
          >
            {props.expanded ? "▾" : "▸"}
          </button>
          <GroupName name={task.name} onRename={props.onRename} />
          <span className="count">
            · {entries.length} {entries.length === 1 ? "entry" : "entries"}
          </span>
        </div>
        <div className="c-rate">
          <RateInput
            rate={task.rate}
            currency={task.currency}
            onCommit={props.onRate}
            onCurrency={props.onCurrency}
          />
        </div>
        <span className="c-amount group-amount">
          {task.rate != null ? formatMoney(earned(total, task.rate), task.currency) : ""}
        </span>
        <span className="c-time group-duration">{formatDuration(total)}</span>
        {isRunning ? (
          <button
            className="c-action round stop"
            title="Stop"
            disabled={props.busy}
            onClick={() => props.onStop(props.runningEntryId!)}
          >
            ■
          </button>
        ) : (
          <button
            className="c-action round play"
            title="Start this task"
            disabled={props.busy}
            onClick={props.onPlay}
          >
            ▶
          </button>
        )}
      </header>

      {props.expanded && (
        <ul className="group-entries">
          {entries.map((e) => {
            const ms = entryMs(e, props.now);
            return (
              <li key={e.id} className={`cols entry-row ${e.stoppedAt ? "" : "running-entry"}`}>
                <span className="c-task entry-when">
                  <DateField
                    value={new Date(e.startedAt)}
                    onCommit={(date) => {
                      if (isTemp(e.id)) return SAVING;
                      const r = moveToDate(e, date, Date.now());
                      if ("error" in r) return r.error;
                      props.onUpdateEntry(e.id, r.body);
                      return null;
                    }}
                  />
                  <span className="when-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="entry-range">
                    <TimeField
                      label="start time"
                      value={new Date(e.startedAt)}
                      onCommit={(hhmm) => {
                        if (isTemp(e.id)) return SAVING;
                        const r = editStart(e, hhmm, Date.now());
                        if ("error" in r) return r.error;
                        props.onUpdateEntry(e.id, { startedAt: r.at.toISOString() });
                        return null;
                      }}
                    />
                    <span className="range-dash">–</span>
                    {e.stoppedAt ? (
                      <TimeField
                        label="end time"
                        value={new Date(e.stoppedAt)}
                        onCommit={(hhmm) => {
                          if (isTemp(e.id)) return SAVING;
                          const r = editEnd(e, hhmm, Date.now());
                          if ("error" in r) return r.error;
                          props.onUpdateEntry(e.id, { stoppedAt: r.at.toISOString() });
                          return null;
                        }}
                      />
                    ) : (
                      <span className="live">now</span>
                    )}
                  </span>
                </span>
                <span className="c-amount entry-amount muted">
                  {task.rate != null ? formatMoney(earned(ms, task.rate), task.currency) : ""}
                </span>
                <span className="c-time entry-duration">{formatDuration(ms)}</span>
                {e.stoppedAt ? (
                  <button
                    className="c-action icon danger"
                    title="Delete entry"
                    onClick={() => confirm("Delete this time entry?") && props.onDelete(e.id)}
                  >
                    ✕
                  </button>
                ) : (
                  <span className="c-action" />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function RunningElsewhere(props: { running: RunningEntry; now: number; busy: boolean; onStop: () => void }) {
  const { entry, task } = props.running;
  return (
    <section className="group is-running running-elsewhere">
      <header className="group-head cols">
        <span className="group-toggle static c-task">
          <span className="live-dot" />
          <span className="group-name">{task.name || <em className="muted">(no description)</em>}</span>
          <span className="muted small">running now · outside this period</span>
        </span>
        <span className="c-time group-duration">{formatDuration(entryMs(entry, props.now))}</span>
        <button className="c-action round stop" title="Stop" disabled={props.busy} onClick={props.onStop}>
          ■
        </button>
      </header>
    </section>
  );
}
