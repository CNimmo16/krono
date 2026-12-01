import { Hono } from "hono";
import { describeRoute, resolver, validator } from "hono-openapi";
import { z } from "zod";
import { createAuth, type Auth, type AuthEnv, type SessionUser } from "./auth";

export type Bindings = AuthEnv & { ASSETS: Fetcher };
export type AppEnv = { Bindings: Bindings; Variables: { auth: Auth; user: SessionUser } };

// ---------- schemas ----------

const Task = z
  .object({
    id: z.number().int(),
    name: z.string(),
    rate: z.number().nullable().describe("Hourly rate for every entry of this task; null when unbilled"),
  })
  .meta({ ref: "Task" });

const Entry = z
  .object({
    id: z.number().int(),
    taskId: z.number().int(),
    startedAt: z.string().describe("ISO 8601 timestamp"),
    stoppedAt: z.string().nullable().describe("ISO 8601 timestamp; null while running"),
  })
  .meta({ ref: "Entry" });

const RunningEntry = z.object({ entry: Entry, task: Task }).meta({ ref: "RunningEntry" });

const TaskGroup = z
  .object({ task: Task, entries: z.array(Entry).describe("Newest first") })
  .meta({ ref: "TaskGroup" });

const Timesheet = z
  .object({
    running: RunningEntry.nullable().describe("The running timer, even if it started outside the period"),
    groups: z.array(TaskGroup).describe("Tasks with entries in the period, most recently active first"),
  })
  .meta({ ref: "Timesheet" });

const StartEntry = z
  .object({
    taskId: z.number().int().positive().optional().describe("Restart an existing task"),
    name: z.string().max(500).optional().describe("Start by name; the task is created if new"),
  })
  .refine((b) => b.taskId !== undefined || b.name !== undefined, "Provide taskId or name")
  .meta({ ref: "StartEntry" });

const UpdateTask = z
  .object({
    name: z
      .string()
      .max(500)
      .optional()
      .describe("Rename. If another task already has this name, the two are merged into it."),
    rate: z.number().nonnegative().nullable().optional(),
  })
  .meta({ ref: "UpdateTask" });

const UpdateEntry = z
  .object({
    startedAt: z.iso.datetime({ offset: true }).optional(),
    stoppedAt: z.iso
      .datetime({ offset: true })
      .optional()
      .describe("Setting this on a running entry stops it at that time"),
  })
  .meta({ ref: "UpdateEntry" });

const Period = z
  .object({
    from: z.iso.datetime({ offset: true }).describe("Inclusive start (entries that started at or after)"),
    to: z.iso.datetime({ offset: true }).describe("Exclusive end"),
  })
  .refine((p) => Date.parse(p.from) < Date.parse(p.to), "from must be before to");

const ErrorBody = z.object({ error: z.string() }).meta({ ref: "Error" });
const IdParam = z.object({ id: z.coerce.number().int().positive() });

// ---------- rows ----------

type TaskRow = { id: number; name: string; rate: number | null };
type EntryRow = { id: number; task_id: number; started_at: string; stopped_at: string | null };
type JoinedRow = EntryRow & { name: string; rate: number | null };

const toTask = (r: TaskRow): z.infer<typeof Task> => ({ id: r.id, name: r.name, rate: r.rate });
const toEntry = (r: EntryRow): z.infer<typeof Entry> => ({
  id: r.id,
  taskId: r.task_id,
  startedAt: r.started_at,
  stoppedAt: r.stopped_at,
});
const toRunning = (r: JoinedRow): z.infer<typeof RunningEntry> => ({
  entry: toEntry(r),
  task: toTask({ id: r.task_id, name: r.name, rate: r.rate }),
});
/** Timestamps are compared as strings in SQL, so always store the canonical UTC form. */
const iso = (s: string) => new Date(s).toISOString();

const JOINED = "SELECT e.id, e.task_id, e.started_at, e.stopped_at, t.name, t.rate FROM entries e JOIN tasks t ON t.id = e.task_id";

// ---------- helpers ----------

const json = (schema: z.ZodType, description: string) => ({
  description,
  content: { "application/json": { schema: resolver(schema) } },
});
const notFound = json(ErrorBody, "Not found");
const unauthorized = json(ErrorBody, "Not signed in");

// ---------- routes ----------

export const api = new Hono<AppEnv>()
  // Better Auth (sign-up/in, sessions, passkeys) lives under /api/auth/*.
  .use(async (c, next) => {
    c.set("auth", createAuth(c.env, c.req.url));
    await next();
  })
  .on(["GET", "POST"], "/auth/*", (c) => c.var.auth.handler(c.req.raw))
  // Everything else requires a session.
  .use("*", async (c, next) => {
    const session = await c.var.auth.api.getSession({ headers: c.req.raw.headers });
    if (!session) return c.json({ error: "Not signed in" }, 401);
    c.set("user", session.user);
    await next();
  })
  .get(
    "/timesheet",
    describeRoute({
      operationId: "getTimesheet",
      tags: ["timesheet"],
      summary: "Entries in a period, grouped by task, plus the running timer",
      responses: { 200: json(Timesheet, "Timesheet"), 400: json(ErrorBody, "Bad period"), 401: unauthorized },
    }),
    validator("query", Period),
    async (c) => {
      const { from, to } = c.req.valid("query");
      const uid = c.var.user.id;
      const [inPeriod, running] = await c.env.DB.batch<JoinedRow>([
        c.env.DB.prepare(
          `${JOINED} WHERE e.user_id = ? AND e.started_at >= ? AND e.started_at < ? ORDER BY e.started_at DESC`,
        ).bind(uid, iso(from), iso(to)),
        c.env.DB.prepare(`${JOINED} WHERE e.user_id = ? AND e.stopped_at IS NULL LIMIT 1`).bind(uid),
      ]);
      // Rows are newest first, so groups come out ordered by most recent activity.
      const groups = new Map<number, z.infer<typeof TaskGroup>>();
      for (const r of inPeriod.results) {
        let g = groups.get(r.task_id);
        if (!g) groups.set(r.task_id, (g = { task: toRunning(r).task, entries: [] }));
        g.entries.push(toEntry(r));
      }
      const run = running.results[0];
      return c.json({ running: run ? toRunning(run) : null, groups: [...groups.values()] }, 200);
    },
  )
  .get(
    "/tasks",
    describeRoute({
      operationId: "listTasks",
      tags: ["tasks"],
      summary: "All tasks, most recently created first",
      responses: { 200: json(z.array(Task), "Tasks"), 401: unauthorized },
    }),
    async (c) => {
      const { results } = await c.env.DB.prepare(
        "SELECT id, name, rate FROM tasks WHERE user_id = ? ORDER BY created_at DESC",
      )
        .bind(c.var.user.id)
        .all<TaskRow>();
      return c.json(results.map(toTask), 200);
    },
  )
  .patch(
    "/tasks/:id",
    describeRoute({
      operationId: "updateTask",
      tags: ["tasks"],
      summary: "Rename a task and/or set its hourly rate (applies to all its entries)",
      description:
        "Renaming to the name of another of your tasks merges this task's entries into that one and deletes " +
        "this task; the response is then the surviving task. Its rate is kept unless it had none.",
      responses: { 200: json(Task, "The updated (or merged-into) task"), 401: unauthorized, 404: notFound },
    }),
    validator("param", IdParam),
    validator("json", UpdateTask),
    async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const uid = c.var.user.id;
      const db = c.env.DB;
      const byId = (taskId: number) =>
        db.prepare("SELECT id, name, rate FROM tasks WHERE id = ? AND user_id = ?").bind(taskId, uid);

      const task = await byId(id).first<TaskRow>();
      if (!task) return c.json({ error: "Task not found" }, 404);

      const name = body.name?.trim();
      const stmts: D1PreparedStatement[] = [];
      let resultId = id;

      if (name !== undefined && name !== task.name) {
        const clash = await db
          .prepare("SELECT id, name, rate FROM tasks WHERE user_id = ? AND name = ?")
          .bind(uid, name)
          .first<TaskRow>();
        if (clash) {
          // Merge into the existing task: move entries over, keep its rate (or inherit ours if it has none).
          resultId = clash.id;
          stmts.push(
            db.prepare("UPDATE entries SET task_id = ? WHERE task_id = ? AND user_id = ?").bind(clash.id, id, uid),
            db.prepare("UPDATE tasks SET rate = COALESCE(rate, ?) WHERE id = ?").bind(task.rate, clash.id),
            db.prepare("DELETE FROM tasks WHERE id = ? AND user_id = ?").bind(id, uid),
          );
        } else {
          stmts.push(db.prepare("UPDATE tasks SET name = ? WHERE id = ?").bind(name, id));
        }
      }
      if (body.rate !== undefined) {
        stmts.push(db.prepare("UPDATE tasks SET rate = ? WHERE id = ?").bind(body.rate, resultId));
      }
      stmts.push(byId(resultId));

      const results = await db.batch<TaskRow>(stmts);
      return c.json(toTask(results[results.length - 1].results[0]), 200);
    },
  )
  .post(
    "/entries/start",
    describeRoute({
      operationId: "startEntry",
      tags: ["entries"],
      summary: "Start a timer for a task (stops any running timer first)",
      responses: { 201: json(RunningEntry, "The new running entry"), 401: unauthorized, 404: notFound },
    }),
    validator("json", StartEntry),
    async (c) => {
      const { taskId, name } = c.req.valid("json");
      const uid = c.var.user.id;
      const now = new Date().toISOString();
      let task: TaskRow | null;
      if (taskId !== undefined) {
        task = await c.env.DB.prepare("SELECT id, name, rate FROM tasks WHERE id = ? AND user_id = ?")
          .bind(taskId, uid)
          .first<TaskRow>();
        if (!task) return c.json({ error: "Task not found" }, 404);
      } else {
        // Find-or-create by name; the no-op update makes RETURNING yield the existing row too.
        task = await c.env.DB.prepare(
          `INSERT INTO tasks (user_id, name, created_at) VALUES (?, ?, ?)
           ON CONFLICT (user_id, name) DO UPDATE SET name = excluded.name
           RETURNING id, name, rate`,
        )
          .bind(uid, name!.trim(), now)
          .first<TaskRow>();
      }
      const [, inserted] = await c.env.DB.batch<EntryRow>([
        c.env.DB.prepare("UPDATE entries SET stopped_at = ? WHERE user_id = ? AND stopped_at IS NULL").bind(now, uid),
        c.env.DB.prepare(
          "INSERT INTO entries (user_id, task_id, started_at) VALUES (?, ?, ?) RETURNING id, task_id, started_at, stopped_at",
        ).bind(uid, task!.id, now),
      ]);
      return c.json({ entry: toEntry(inserted.results[0]), task: toTask(task!) }, 201);
    },
  )
  .post(
    "/entries/:id/stop",
    describeRoute({
      operationId: "stopEntry",
      tags: ["entries"],
      summary: "Stop a running timer",
      responses: { 200: json(Entry, "The stopped entry"), 401: unauthorized, 404: notFound },
    }),
    validator("param", IdParam),
    async (c) => {
      const { id } = c.req.valid("param");
      const row = await c.env.DB.prepare(
        "UPDATE entries SET stopped_at = COALESCE(stopped_at, ?) WHERE id = ? AND user_id = ? RETURNING id, task_id, started_at, stopped_at",
      )
        .bind(new Date().toISOString(), id, c.var.user.id)
        .first<EntryRow>();
      if (!row) return c.json({ error: "Entry not found" }, 404);
      return c.json(toEntry(row), 200);
    },
  )
  .patch(
    "/entries/:id",
    describeRoute({
      operationId: "updateEntry",
      tags: ["entries"],
      summary: "Adjust an entry's start/stop time",
      description: "The start must be before the stop, and neither may be in the future.",
      responses: {
        200: json(Entry, "The updated entry"),
        400: json(ErrorBody, "Invalid times"),
        401: unauthorized,
        404: notFound,
      },
    }),
    validator("param", IdParam),
    validator("json", UpdateEntry),
    async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const cols = "id, task_id, started_at, stopped_at";
      const current = await c.env.DB.prepare(`SELECT ${cols} FROM entries WHERE id = ? AND user_id = ?`)
        .bind(id, c.var.user.id)
        .first<EntryRow>();
      if (!current) return c.json({ error: "Entry not found" }, 404);

      const startedAt = body.startedAt ? iso(body.startedAt) : current.started_at;
      const stoppedAt = body.stoppedAt ? iso(body.stoppedAt) : current.stopped_at;
      const now = Date.now();
      if (Date.parse(startedAt) > now || (stoppedAt && Date.parse(stoppedAt) > now)) {
        return c.json({ error: "Times can't be in the future" }, 400);
      }
      if (stoppedAt && Date.parse(stoppedAt) <= Date.parse(startedAt)) {
        return c.json({ error: "The end time must be after the start time" }, 400);
      }

      const row = await c.env.DB.prepare(
        `UPDATE entries SET started_at = ?, stopped_at = ? WHERE id = ? AND user_id = ? RETURNING ${cols}`,
      )
        .bind(startedAt, stoppedAt, id, c.var.user.id)
        .first<EntryRow>();
      return c.json(toEntry(row!), 200);
    },
  )
  .delete(
    "/entries/:id",
    describeRoute({
      operationId: "deleteEntry",
      tags: ["entries"],
      summary: "Delete an entry",
      responses: { 204: { description: "Deleted" }, 401: unauthorized, 404: notFound },
    }),
    validator("param", IdParam),
    async (c) => {
      const { id } = c.req.valid("param");
      const { meta } = await c.env.DB.prepare("DELETE FROM entries WHERE id = ? AND user_id = ?")
        .bind(id, c.var.user.id)
        .run();
      if (!meta.changes) return c.json({ error: "Entry not found" }, 404);
      return c.body(null, 204);
    },
  );
