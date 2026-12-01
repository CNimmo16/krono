// Optimistic updates: apply a change to every cached timesheet immediately, roll back if the server
// rejects it, and refetch once it settles so the cache ends up matching the server exactly.
import { useMutation, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import {
  deleteEntryMutation,
  startEntryMutation,
  stopEntryMutation,
  updateEntryMutation,
  updateTaskMutation,
} from "./api/@tanstack/react-query.gen";
import type { Entry, Task, TaskGroup, Timesheet } from "./api";
import { DEFAULT_CURRENCY } from "../shared/currencies";

type TimesheetKey = [{ _id: "getTimesheet"; query: { from: string; to: string } }];
const TIMESHEETS = [{ _id: "getTimesheet" }];
const TASKS = [{ _id: "listTasks" }];

/** Entries created optimistically get negative ids until the server answers with the real one. */
let nextTempId = -1;
export const isTemp = (id: number) => id < 0;

// ---------- pure cache transforms ----------

const inPeriod = (key: TimesheetKey, startedAt: string) => {
  const t = Date.parse(startedAt);
  return t >= Date.parse(key[0].query.from) && t < Date.parse(key[0].query.to);
};

/** Re-establish the server's ordering: entries newest first, groups by most recent entry. */
function normalise(groups: TaskGroup[]): TaskGroup[] {
  return groups
    .filter((g) => g.entries.length > 0)
    .map((g) => ({ ...g, entries: [...g.entries].sort((a, b) => b.startedAt.localeCompare(a.startedAt)) }))
    .sort((a, b) => b.entries[0].startedAt.localeCompare(a.entries[0].startedAt));
}

/** Change one entry wherever it appears; drop it from periods it no longer starts in. */
function patchEntry(data: Timesheet, key: TimesheetKey, id: number, patch: Partial<Entry>): Timesheet {
  const groups = data.groups.map((g) => ({
    ...g,
    entries: g.entries.flatMap((e) => {
      if (e.id !== id) return [e];
      const updated = { ...e, ...patch };
      return inPeriod(key, updated.startedAt) ? [updated] : [];
    }),
  }));
  const running =
    data.running?.entry.id === id
      ? patch.stoppedAt
        ? null
        : { ...data.running, entry: { ...data.running.entry, ...patch } }
      : data.running;
  return { running, groups: normalise(groups) };
}

function removeEntry(data: Timesheet, id: number): Timesheet {
  return {
    running: data.running?.entry.id === id ? null : data.running,
    groups: normalise(data.groups.map((g) => ({ ...g, entries: g.entries.filter((e) => e.id !== id) }))),
  };
}

function addRunning(data: Timesheet, key: TimesheetKey, entry: Entry, task: Task): Timesheet {
  // Starting a timer stops whatever was running.
  const stoppedAt = entry.startedAt;
  let groups = data.groups.map((g) => ({
    ...g,
    entries: g.entries.map((e) => (e.stoppedAt ? e : { ...e, stoppedAt })),
  }));
  if (inPeriod(key, entry.startedAt)) {
    const existing = groups.find((g) => g.task.id === task.id);
    groups = existing
      ? groups.map((g) => (g === existing ? { ...g, entries: [entry, ...g.entries] } : g))
      : [{ task, entries: [entry] }, ...groups];
  }
  return { running: { entry, task }, groups: normalise(groups) };
}

function patchTask(data: Timesheet, id: number, patch: Partial<Task>): Timesheet {
  const fix = (t: Task) => (t.id === id ? { ...t, ...patch } : t);
  return {
    running: data.running && { ...data.running, task: fix(data.running.task) },
    groups: data.groups.map((g) => ({ ...g, task: fix(g.task) })),
  };
}

/** Swap a temporary id (entry or task) for the server's real one. */
function replaceIds(
  data: Timesheet,
  tempEntry: number,
  real: Entry,
  tempTask: number,
  realTask: Task,
): Timesheet {
  const fixTask = (t: Task) => (t.id === tempTask ? realTask : t);
  const fixEntry = (e: Entry) => (e.id === tempEntry ? { ...e, id: real.id, taskId: realTask.id } : e);
  return {
    running: data.running && { task: fixTask(data.running.task), entry: fixEntry(data.running.entry) },
    groups: data.groups.map((g) => ({ task: fixTask(g.task), entries: g.entries.map(fixEntry) })),
  };
}

// ---------- plumbing ----------

/** Apply `fn` to every cached timesheet, returning a snapshot to roll back to. */
async function applyToTimesheets(qc: QueryClient, fn: (data: Timesheet, key: TimesheetKey) => Timesheet) {
  await qc.cancelQueries({ queryKey: TIMESHEETS });
  const snapshot = qc.getQueriesData<Timesheet>({ queryKey: TIMESHEETS });
  for (const [key, data] of snapshot) {
    if (data) qc.setQueryData<Timesheet>(key, fn(data, key as unknown as TimesheetKey));
  }
  return snapshot;
}

function rollback(qc: QueryClient, snapshot?: [QueryKey, Timesheet | undefined][]) {
  for (const [key, data] of snapshot ?? []) qc.setQueryData(key, data);
}

function findTask(qc: QueryClient, match: (t: Task) => boolean): Task | undefined {
  for (const [, data] of qc.getQueriesData<Timesheet>({ queryKey: TIMESHEETS })) {
    const t =
      data?.groups.find((g) => match(g.task))?.task ??
      (data?.running && match(data.running.task) ? data.running.task : undefined);
    if (t) return t;
  }
  for (const [, tasks] of qc.getQueriesData<Task[]>({ queryKey: TASKS })) {
    const t = tasks?.find(match);
    if (t) return t;
  }
}

type Ctx = { snapshot: [QueryKey, Timesheet | undefined][] };

export function useTimesheetMutations() {
  const qc = useQueryClient();
  const settle = () =>
    Promise.all([qc.invalidateQueries({ queryKey: TIMESHEETS }), qc.invalidateQueries({ queryKey: TASKS })]);

  const start = useMutation({
    ...startEntryMutation(),
    onMutate: async ({ body = {} }): Promise<Ctx & { tempEntry: number; tempTask: number }> => {
      const name = body.name?.trim();
      const task: Task = findTask(qc, (t) =>
        body.taskId !== undefined ? t.id === body.taskId : t.name === name,
      ) ?? {
        id: nextTempId--,
        name: name ?? "",
        rate: null,
        currency: body.currency ?? DEFAULT_CURRENCY,
      };
      const entry: Entry = {
        id: nextTempId--,
        taskId: task.id,
        startedAt: new Date().toISOString(),
        stoppedAt: null,
      };
      const snapshot = await applyToTimesheets(qc, (d, k) => addRunning(d, k, entry, task));
      return { snapshot, tempEntry: entry.id, tempTask: task.id };
    },
    onSuccess: (res, _vars, ctx) => {
      // Swap in real ids straight away so the new entry can be stopped or edited before the refetch lands.
      if (ctx) applyToTimesheets(qc, (d) => replaceIds(d, ctx.tempEntry, res.entry, ctx.tempTask, res.task));
    },
    onError: (_e, _v, ctx) => rollback(qc, ctx?.snapshot),
    onSettled: settle,
  });

  const stop = useMutation({
    ...stopEntryMutation(),
    onMutate: async ({ path }): Promise<Ctx> => ({
      snapshot: await applyToTimesheets(qc, (d, k) =>
        patchEntry(d, k, path.id, { stoppedAt: new Date().toISOString() }),
      ),
    }),
    onError: (_e, _v, ctx) => rollback(qc, ctx?.snapshot),
    onSettled: settle,
  });

  const updateEntry = useMutation({
    ...updateEntryMutation(),
    onMutate: async ({ path, body = {} }): Promise<Ctx> => ({
      snapshot: await applyToTimesheets(qc, (d, k) => patchEntry(d, k, path.id, body)),
    }),
    onError: (_e, _v, ctx) => rollback(qc, ctx?.snapshot),
    onSettled: settle,
  });

  const remove = useMutation({
    ...deleteEntryMutation(),
    onMutate: async ({ path }): Promise<Ctx> => ({
      snapshot: await applyToTimesheets(qc, (d) => removeEntry(d, path.id)),
    }),
    onError: (_e, _v, ctx) => rollback(qc, ctx?.snapshot),
    onSettled: settle,
  });

  const updateTask = useMutation({
    ...updateTaskMutation(),
    // Rate and currency changes are instant; renames wait for the server because they may merge two groups.
    onMutate: async ({ path, body = {} }): Promise<Ctx> => {
      if (body.name !== undefined) return { snapshot: [] };
      const patch: Partial<Task> = {};
      if (body.rate !== undefined) patch.rate = body.rate;
      if (body.currency !== undefined) patch.currency = body.currency;
      return { snapshot: await applyToTimesheets(qc, (d) => patchTask(d, path.id, patch)) };
    },
    onError: (_e, _v, ctx) => rollback(qc, ctx?.snapshot),
    onSettled: settle,
  });

  return { start, stop, updateEntry, remove, updateTask };
}
