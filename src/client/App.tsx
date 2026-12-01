import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteEntryMutation,
  listEntriesOptions,
  listEntriesQueryKey,
  startEntryMutation,
  stopEntryMutation,
  updateEntryMutation,
} from "./api/@tanstack/react-query.gen";
import type { Entry } from "./api";
import { authClient } from "./auth";
import { AuthScreen } from "./AuthScreen";

const CURRENCIES = ["USD", "GBP", "EUR", "AUD", "CAD", "NZD", "JPY"];

// ---------- formatting helpers ----------

const durationMs = (e: Entry, now: number) =>
  (e.stoppedAt ? Date.parse(e.stoppedAt) : now) - Date.parse(e.startedAt);

function formatDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

const amountOf = (e: Entry, now: number) =>
  e.rate == null ? 0 : (durationMs(e, now) / 3_600_000) * e.rate;

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

function dayLabel(date: Date) {
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

function parseRate(value: string): number | null {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return active ? now : Date.now();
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
  const entries = useQuery(listEntriesOptions());
  const invalidate = () => qc.invalidateQueries({ queryKey: listEntriesQueryKey() });

  const start = useMutation({ ...startEntryMutation(), onSuccess: invalidate });
  const stop = useMutation({ ...stopEntryMutation(), onSuccess: invalidate });
  const update = useMutation({ ...updateEntryMutation(), onSuccess: invalidate });
  const remove = useMutation({ ...deleteEntryMutation(), onSuccess: invalidate });

  const list = entries.data ?? [];
  const running = list.find((e) => !e.stoppedAt);
  const now = useNow(!!running);
  const { currency, setCurrency, money } = useCurrency();

  const days = useMemo(() => {
    const groups = new Map<string, Entry[]>();
    for (const e of list) {
      if (!e.stoppedAt) continue;
      const key = new Date(e.startedAt).toDateString();
      groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    return [...groups.entries()];
  }, [list]);

  const startTask = (description: string, rate: number | null) =>
    start.mutate({ body: { description, rate } });

  const error = entries.error ?? start.error ?? stop.error ?? update.error ?? remove.error;

  return (
    <div className="page">
      <header className="topnav">
        <span className="logo">⏱ Clockd</span>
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
        <TimerBar
          key={running?.id ?? "idle"}
          running={running}
          now={now}
          busy={start.isPending || stop.isPending}
          onStart={startTask}
          onStop={(id) => stop.mutate({ path: { id } })}
          onUpdate={(id, body) => update.mutate({ path: { id }, body })}
        />

        {error && <p className="error">Something went wrong: {String((error as any)?.error ?? error)}</p>}
        {entries.isPending && <p className="muted">Loading…</p>}
        {!entries.isPending && days.length === 0 && !running && (
          <p className="empty">No time tracked yet. Type a task above and hit Start.</p>
        )}

        {days.map(([key, items]) => {
          const total = items.reduce((s, e) => s + durationMs(e, now), 0);
          const billed = items.reduce((s, e) => s + amountOf(e, now), 0);
          return (
            <section key={key} className="day">
              <header>
                <span>{dayLabel(new Date(key))}</span>
                <span className="day-total">
                  {billed > 0 && <span className="muted">{money(billed)}</span>}
                  <span>
                    Total: <strong>{formatDuration(total)}</strong>
                  </span>
                </span>
              </header>
              {items.map((e) => (
                <EntryRow
                  key={e.id}
                  entry={e}
                  now={now}
                  money={money}
                  onUpdate={(body) => update.mutate({ path: { id: e.id }, body })}
                  onResume={() => startTask(e.description, e.rate)}
                  onDelete={() => remove.mutate({ path: { id: e.id } })}
                />
              ))}
            </section>
          );
        })}
      </main>
    </div>
  );
}

// ---------- timer bar ----------

function TimerBar(props: {
  running?: Entry;
  now: number;
  busy: boolean;
  onStart: (description: string, rate: number | null) => void;
  onStop: (id: number) => void;
  onUpdate: (id: number, body: { description?: string; rate?: number | null }) => void;
}) {
  const { running } = props;
  const [description, setDescription] = useState(running?.description ?? "");
  const [rate, setRate] = useState(running?.rate?.toString() ?? "");

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (running) props.onStop(running.id);
    else props.onStart(description, parseRate(rate));
  };

  return (
    <form className={`timer ${running ? "is-running" : ""}`} onSubmit={submit}>
      <input
        className="timer-desc"
        placeholder="What are you working on?"
        value={description}
        autoFocus
        onChange={(e) => setDescription(e.target.value)}
        onBlur={() =>
          running &&
          description !== running.description &&
          props.onUpdate(running.id, { description })
        }
      />
      <label className="rate-input" title="Hourly rate">
        <input
          inputMode="decimal"
          placeholder="Rate"
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          onBlur={() =>
            running &&
            parseRate(rate) !== running.rate &&
            props.onUpdate(running.id, { rate: parseRate(rate) })
          }
        />
        <span>/h</span>
      </label>
      <span className="timer-clock">
        {formatDuration(running ? props.now - Date.parse(running.startedAt) : 0)}
      </span>
      <button type="submit" className={running ? "btn stop" : "btn start"} disabled={props.busy}>
        {running ? "Stop" : "Start"}
      </button>
    </form>
  );
}

// ---------- entry row ----------

function EntryRow(props: {
  entry: Entry;
  now: number;
  money: (n: number) => string;
  onUpdate: (body: { description?: string; rate?: number | null }) => void;
  onResume: () => void;
  onDelete: () => void;
}) {
  const { entry: e } = props;
  const [description, setDescription] = useState(e.description);
  const [rate, setRate] = useState(e.rate?.toString() ?? "");
  useEffect(() => setDescription(e.description), [e.description]);
  useEffect(() => setRate(e.rate?.toString() ?? ""), [e.rate]);

  const amount = amountOf(e, props.now);

  return (
    <div className="entry">
      <input
        className="entry-desc"
        value={description}
        placeholder="(no description)"
        onChange={(ev) => setDescription(ev.target.value)}
        onBlur={() => description !== e.description && props.onUpdate({ description })}
        onKeyDown={(ev) => ev.key === "Enter" && ev.currentTarget.blur()}
      />
      <label className="rate-input small" title="Hourly rate">
        <input
          inputMode="decimal"
          placeholder="Rate"
          value={rate}
          onChange={(ev) => setRate(ev.target.value)}
          onBlur={() => parseRate(rate) !== e.rate && props.onUpdate({ rate: parseRate(rate) })}
          onKeyDown={(ev) => ev.key === "Enter" && ev.currentTarget.blur()}
        />
        <span>/h</span>
      </label>
      <span className="entry-amount">{e.rate != null ? props.money(amount) : ""}</span>
      <span className="entry-range muted">
        {timeFmt.format(new Date(e.startedAt))} – {timeFmt.format(new Date(e.stoppedAt!))}
      </span>
      <span className="entry-duration">{formatDuration(durationMs(e, props.now))}</span>
      <button className="icon" title="Start again" onClick={props.onResume}>
        ▶
      </button>
      <button
        className="icon danger"
        title="Delete"
        onClick={() => confirm("Delete this entry?") && props.onDelete()}
      >
        ✕
      </button>
    </div>
  );
}
