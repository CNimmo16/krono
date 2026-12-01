import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteEntryMutation,
  getTimesheetOptions,
  listTasksOptions,
  startEntryMutation,
  stopEntryMutation,
  updateEntryMutation,
  updateTaskMutation,
} from "./api/@tanstack/react-query.gen";
import type { Entry, RunningEntry, Task, TaskGroup } from "./api";
import { authClient } from "./auth";
import { AuthScreen } from "./AuthScreen";
import {
  addDays,
  fromInputDate,
  periodLabel,
  presetPeriod,
  toInputDate,
  type Period,
  type PeriodKind,
} from "./period";

const CURRENCIES = ["USD", "GBP", "EUR", "AUD", "CAD", "NZD", "JPY"];
const PERIODS: { kind: PeriodKind; label: string }[] = [
  { kind: "today", label: "Today" },
  { kind: "week", label: "This week" },
  { kind: "month", label: "This month" },
  { kind: "custom", label: "Custom" },
];

// ---------- formatting helpers ----------

const durationMs = (e: Entry, now: number) =>
  (e.stoppedAt ? Date.parse(e.stoppedAt) : now) - Date.parse(e.startedAt);

function formatDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

const amount = (ms: number, rate: number | null) => (rate == null ? 0 : (ms / 3_600_000) * rate);
const groupMs = (g: TaskGroup, now: number) => g.entries.reduce((s, e) => s + durationMs(e, now), 0);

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

function useCurrency() {
  const [currency, setCurrency] = useState(() => localStorage.getItem("currency") ?? "USD");
  useEffect(() => localStorage.setItem("currency", currency), [currency]);
  const fmt = useMemo(
    () => new Intl.NumberFormat(undefined, { style: "currency", currency }),
    [currency],
  );
  return { currency, setCurrency, money: (n: number) => fmt.format(n) };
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

  const invalidate = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: [{ _id: "getTimesheet" }] }),
      qc.invalidateQueries({ queryKey: [{ _id: "listTasks" }] }),
    ]);
  const start = useMutation({ ...startEntryMutation(), onSuccess: invalidate });
  const stop = useMutation({ ...stopEntryMutation(), onSuccess: invalidate });
  const updateTask = useMutation({ ...updateTaskMutation(), onSuccess: invalidate });
  const remove = useMutation({ ...deleteEntryMutation(), onSuccess: invalidate });
  const updateEntry = useMutation({ ...updateEntryMutation(), onSuccess: invalidate });

  const running = timesheet.data?.running ?? null;
  const groups = timesheet.data?.groups ?? [];
  const now = useNow(!!running);
  const { currency, setCurrency, money } = useCurrency();

  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const toggle = (id: number) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const totalMs = groups.reduce((s, g) => s + groupMs(g, now), 0);
  const totalAmount = groups.reduce((s, g) => s + amount(groupMs(g, now), g.task.rate), 0);
  // A group is "running" only if the running entry itself falls inside the selected period.
  const hasRunning = (g: TaskGroup) => !!running && g.entries.some((e) => e.id === running.entry.id);
  const runningShown = groups.some(hasRunning);
  const busy = start.isPending || stop.isPending;

  const error =
    timesheet.error ?? start.error ?? stop.error ?? updateTask.error ?? updateEntry.error ?? remove.error;

  return (
    <div className="page">
      <header className="topnav">
        <span className="logo">⏱ Krono</span>
        <div className="user">
          <label className="currency">
            Currency
            <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {CURRENCIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <span>{email}</span>
          <button
            className="link"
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
          money={money}
          onStart={(name) => start.mutateAsync({ body: { name } })}
        />

        <PeriodBar period={period} onChange={setPeriod} />

        {error && (
          <p className="error">Something went wrong: {String((error as any)?.error ?? error)}</p>
        )}

        {running && !runningShown && (
          <RunningElsewhere
            running={running}
            now={now}
            busy={busy}
            onStop={() => stop.mutate({ path: { id: running.entry.id } })}
          />
        )}

        <section className="summary">
          <span>
            <strong>{PERIODS.find((p) => p.kind === period.kind)!.label}</strong>
            <span className="muted"> · {periodLabel(period)}</span>
          </span>
          <span className="summary-totals">
            {totalAmount > 0 && <span className="muted">{money(totalAmount)}</span>}
            <span>
              Total: <strong>{formatDuration(totalMs)}</strong>
            </span>
          </span>
        </section>

        {timesheet.isPending && <p className="muted">Loading…</p>}
        {!timesheet.isPending && groups.length === 0 && (
          <p className="empty">No time tracked in this period.</p>
        )}

        {groups.map((g) => (
          <Group
            key={g.task.id}
            group={g}
            runningEntryId={hasRunning(g) ? running!.entry.id : null}
            now={now}
            money={money}
            busy={busy}
            expanded={!collapsed.has(g.task.id)}
            onToggle={() => toggle(g.task.id)}
            onRate={(rate) => updateTask.mutate({ path: { id: g.task.id }, body: { rate } })}
            onRename={(name) => updateTask.mutate({ path: { id: g.task.id }, body: { name } })}
            onPlay={() => start.mutate({ body: { taskId: g.task.id } })}
            onStop={(id) => stop.mutate({ path: { id } })}
            onDelete={(id) => remove.mutate({ path: { id } })}
            onUpdateEntry={(id, body) => updateEntry.mutate({ path: { id }, body })}
          />
        ))}
      </main>
    </div>
  );
}

// ---------- start bar ----------

const MAX_SUGGESTIONS = 8;

function StartBar(props: {
  running: RunningEntry | null;
  busy: boolean;
  tasks: Task[];
  money: (n: number) => string;
  onStart: (name: string) => Promise<unknown>;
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

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (blocked || props.busy) return;
    setOpen(false);
    await props.onStart(name);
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
          onFocus={() => setOpen(true)}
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
                {t.rate != null && <span className="muted">{props.money(t.rate)}/h</span>}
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

// ---------- period toggle ----------

function PeriodBar({ period, onChange }: { period: Period; onChange: (p: Period) => void }) {
  const [customFrom, setCustomFrom] = useState(toInputDate(period.from));
  const [customTo, setCustomTo] = useState(toInputDate(addDays(period.to, -1)));

  const applyCustom = (fromStr: string, toStr: string) => {
    setCustomFrom(fromStr);
    setCustomTo(toStr);
    const from = fromInputDate(fromStr);
    const last = fromInputDate(toStr);
    if (from && last && from <= last) onChange({ kind: "custom", from, to: addDays(last, 1) });
  };

  return (
    <div className="period">
      <div className="segmented" role="tablist">
        {PERIODS.map(({ kind, label }) => (
          <button
            key={kind}
            role="tab"
            aria-selected={period.kind === kind}
            className={period.kind === kind ? "active" : ""}
            onClick={() =>
              kind === "custom" ? applyCustom(customFrom, customTo) : onChange(presetPeriod(kind))
            }
          >
            {label}
          </button>
        ))}
      </div>
      {period.kind === "custom" && (
        <div className="custom-range">
          <input
            type="date"
            aria-label="From"
            value={customFrom}
            max={customTo}
            onChange={(e) => applyCustom(e.target.value, customTo)}
          />
          <span className="muted">to</span>
          <input
            type="date"
            aria-label="To"
            value={customTo}
            min={customFrom}
            onChange={(e) => applyCustom(customFrom, e.target.value)}
          />
        </div>
      )}
    </div>
  );
}

// ---------- groups ----------

function RateInput({ rate, onCommit }: { rate: number | null; onCommit: (r: number | null) => void }) {
  const [value, setValue] = useState(rate?.toString() ?? "");
  useEffect(() => setValue(rate?.toString() ?? ""), [rate]);
  return (
    <label className="rate-input small" title="Hourly rate for this task">
      <input
        inputMode="decimal"
        placeholder="Rate"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => parseRate(value) !== rate && onCommit(parseRate(value))}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
      <span>/h</span>
    </label>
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
  money: (n: number) => string;
  busy: boolean;
  expanded: boolean;
  onToggle: () => void;
  onRate: (rate: number | null) => void;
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
      <header className="group-head">
        {/* Clicking the row toggles it; clicking the name itself edits it. */}
        <div className="group-toggle" onClick={props.onToggle}>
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
          <span className="count">{entries.length}</span>
        </div>
        <RateInput rate={task.rate} onCommit={props.onRate} />
        <span className="group-amount">{task.rate != null ? props.money(amount(total, task.rate)) : ""}</span>
        <span className="group-duration">{formatDuration(total)}</span>
        {isRunning ? (
          <button
            className="round stop"
            title="Stop"
            disabled={props.busy}
            onClick={() => props.onStop(props.runningEntryId!)}
          >
            ■
          </button>
        ) : (
          <button className="round play" title="Start this task" disabled={props.busy} onClick={props.onPlay}>
            ▶
          </button>
        )}
      </header>

      {props.expanded && (
        <ul className="group-entries">
          {entries.map((e) => {
            const ms = durationMs(e, props.now);
            return (
              <li key={e.id} className={e.stoppedAt ? "" : "running-entry"}>
                <span className="entry-date">{dateFmt.format(new Date(e.startedAt))}</span>
                <span className="entry-range">
                  <TimeField
                    label="start time"
                    value={new Date(e.startedAt)}
                    onCommit={(hhmm) => {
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
                <span className="entry-amount muted">
                  {task.rate != null ? props.money(amount(ms, task.rate)) : ""}
                </span>
                <span className="entry-duration">{formatDuration(ms)}</span>
                {e.stoppedAt ? (
                  <button
                    className="icon danger"
                    title="Delete entry"
                    onClick={() => confirm("Delete this time entry?") && props.onDelete(e.id)}
                  >
                    ✕
                  </button>
                ) : (
                  <span className="icon-spacer" />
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
      <header className="group-head">
        <span className="group-toggle static">
          <span className="live-dot" />
          <span className="group-name">{task.name || <em className="muted">(no description)</em>}</span>
          <span className="muted small">running now · outside this period</span>
        </span>
        <span className="group-duration">{formatDuration(durationMs(entry, props.now))}</span>
        <button className="round stop" title="Stop" disabled={props.busy} onClick={props.onStop}>
          ■
        </button>
      </header>
    </section>
  );
}

