import { Hono } from "hono";
import { describeRoute, resolver, validator } from "hono-openapi";
import { z } from "zod";
import { createAuth, type Auth, type AuthEnv, type SessionUser } from "./auth";
import { CURRENCIES, DEFAULT_CURRENCY } from "../shared/currencies";
import { getRates } from "./rates";
import { TAX_SYSTEMS, UK_REGIONS, US_FILING_STATUSES } from "../shared/tax";

export type Bindings = AuthEnv & { ASSETS: Fetcher };
export type AppEnv = { Bindings: Bindings; Variables: { auth: Auth; user: SessionUser } };

// ---------- schemas ----------

const Task = z
  .object({
    id: z.number().int(),
    name: z.string(),
    rate: z.number().nullable().describe("Hourly rate for every entry of this task; null when unbilled"),
    currency: z.enum(CURRENCIES).describe("Currency the rate is in"),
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
    currency: z
      .enum(CURRENCIES)
      .optional()
      .describe("Currency for a task created by this call (default USD); existing tasks keep theirs"),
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
    currency: z.enum(CURRENCIES).optional(),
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

const Rates = z
  .object({
    base: z.enum(CURRENCIES),
    date: z.string().describe("Publication date of the rates (YYYY-MM-DD)"),
    rates: z.record(z.enum(CURRENCIES), z.number()).describe("Units of each currency per 1 unit of base"),
  })
  .meta({ ref: "Rates" });

const OtherIncome = z
  .object({
    employment: z.number().nonnegative().max(1e9).describe("Gross pay from employment"),
    selfEmployment: z.number().nonnegative().max(1e9).describe("Self-employed profit"),
  })
  .meta({ ref: "OtherIncome" });

const TaxSettings = z
  .object({
    system: z.enum(TAX_SYSTEMS),
    ukRegion: z.enum(UK_REGIONS).describe("england also covers Wales and Northern Ireland"),
    usFilingStatus: z.enum(US_FILING_STATUSES),
    usStateRate: z.number().min(0).max(50).describe("Flat state/local income tax, percent of profit"),
    otherIncome: z
      .record(z.string().regex(/^(uk|us)-\d{4}$/), OtherIncome)
      .describe("Earnings not tracked in Krono, by tax year (e.g. uk-2026), in that system's currency"),
  })
  .meta({ ref: "TaxSettings" });

const TaxSettingsResult = z.object({ settings: TaxSettings.nullable() }).meta({ ref: "TaxSettingsResult" });

const ErrorBody = z.object({ error: z.string() }).meta({ ref: "Error" });
const IdParam = z.object({ id: z.coerce.number().int().positive() });

// ---------- rows ----------

type Currency = (typeof CURRENCIES)[number];
type TaskRow = { id: number; name: string; rate: number | null; currency: Currency };
type EntryRow = { id: number; task_id: number; started_at: string; stopped_at: string | null };
type JoinedRow = EntryRow & { name: string; rate: number | null; currency: Currency };

const toTask = (r: TaskRow): z.infer<typeof Task> => ({
  id: r.id,
  name: r.name,
  rate: r.rate,
  currency: r.currency,
});
const toEntry = (r: EntryRow): z.infer<typeof Entry> => ({
  id: r.id,
  taskId: r.task_id,
  startedAt: r.started_at,
  stoppedAt: r.stopped_at,
});
const toRunning = (r: JoinedRow): z.infer<typeof RunningEntry> => ({
  entry: toEntry(r),
  task: toTask({ id: r.task_id, name: r.name, rate: r.rate, currency: r.currency }),
});
/** Timestamps are compared as strings in SQL, so always store the canonical UTC form. */
const iso = (s: string) => new Date(s).toISOString();

const JOINED =
  "SELECT e.id, e.task_id, e.started_at, e.stopped_at, t.name, t.rate, t.currency FROM entries e JOIN tasks t ON t.id = e.task_id";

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
    "/rates",
    describeRoute({
      operationId: "getRates",
      tags: ["rates"],
      summary: "Latest exchange rates (ECB reference rates via Frankfurter, cached for an hour)",
      responses: {
        200: json(Rates, "Rates"),
        401: unauthorized,
        502: json(ErrorBody, "Rates source unavailable"),
      },
    }),
    validator("query", z.object({ base: z.enum(CURRENCIES) })),
    async (c) => {
      try {
        return c.json(await getRates(c.req.valid("query").base), 200);
      } catch (e) {
        console.error("rates", e);
        return c.json({ error: "Exchange rates are unavailable right now" }, 502);
      }
    },
  )
  .get(
    "/tax-settings",
    describeRoute({
      operationId: "getTaxSettings",
      tags: ["tax"],
      summary: "Tax setup for the net earnings estimate; null until configured",
      responses: { 200: json(TaxSettingsResult, "Tax settings"), 401: unauthorized },
    }),
    async (c) => {
      const row = await c.env.DB.prepare("SELECT settings FROM tax_settings WHERE user_id = ?")
        .bind(c.var.user.id)
        .first<{ settings: string }>();
      const parsed = row && TaxSettings.safeParse(JSON.parse(row.settings));
      return c.json({ settings: parsed?.success ? parsed.data : null }, 200);
    },
  )
  .put(
    "/tax-settings",
    describeRoute({
      operationId: "putTaxSettings",
      tags: ["tax"],
      summary: "Save the tax setup",
      responses: { 200: json(TaxSettingsResult, "Saved settings"), 401: unauthorized },
    }),
    validator("json", TaxSettings),
    async (c) => {
      const settings = c.req.valid("json");
      await c.env.DB.prepare(
        `INSERT INTO tax_settings (user_id, settings) VALUES (?, ?)
         ON CONFLICT (user_id) DO UPDATE SET settings = excluded.settings`,
      )
        .bind(c.var.user.id, JSON.stringify(settings))
        .run();
      return c.json({ settings }, 200);
    },
  )
  .delete(
    "/tax-settings",
    describeRoute({
      operationId: "deleteTaxSettings",
      tags: ["tax"],
      summary: "Remove the tax setup",
      responses: { 204: { description: "Removed" }, 401: unauthorized },
    }),
    async (c) => {
      await c.env.DB.prepare("DELETE FROM tax_settings WHERE user_id = ?").bind(c.var.user.id).run();
      return c.body(null, 204);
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
        "SELECT id, name, rate, currency FROM tasks WHERE user_id = ? ORDER BY created_at DESC",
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
      summary: "Rename a task and/or set its hourly rate and currency (applies to all its entries)",
      description:
        "Renaming to the name of another of your tasks merges this task's entries into that one and deletes " +
        "this task; the response is then the surviving task. Its rate and currency are kept unless it had no rate.",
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
        db
          .prepare("SELECT id, name, rate, currency FROM tasks WHERE id = ? AND user_id = ?")
          .bind(taskId, uid);

      const task = await byId(id).first<TaskRow>();
      if (!task) return c.json({ error: "Task not found" }, 404);

      const name = body.name?.trim();
      const stmts: D1PreparedStatement[] = [];
      let resultId = id;

      if (name !== undefined && name !== task.name) {
        const clash = await db
          .prepare("SELECT id, name, rate, currency FROM tasks WHERE user_id = ? AND name = ?")
          .bind(uid, name)
          .first<TaskRow>();
        if (clash) {
          // Merge into the existing task: move entries over, keep its rate and currency (or inherit ours if it
          // has no rate). SET expressions all see the old row, so the CASE tests the original rate.
          resultId = clash.id;
          stmts.push(
            db
              .prepare("UPDATE entries SET task_id = ? WHERE task_id = ? AND user_id = ?")
              .bind(clash.id, id, uid),
            db
              .prepare(
                "UPDATE tasks SET currency = CASE WHEN rate IS NULL THEN ? ELSE currency END, rate = COALESCE(rate, ?) WHERE id = ?",
              )
              .bind(task.currency, task.rate, clash.id),
            db.prepare("DELETE FROM tasks WHERE id = ? AND user_id = ?").bind(id, uid),
          );
        } else {
          stmts.push(db.prepare("UPDATE tasks SET name = ? WHERE id = ?").bind(name, id));
        }
      }
      if (body.rate !== undefined) {
        stmts.push(db.prepare("UPDATE tasks SET rate = ? WHERE id = ?").bind(body.rate, resultId));
      }
      if (body.currency !== undefined) {
        stmts.push(db.prepare("UPDATE tasks SET currency = ? WHERE id = ?").bind(body.currency, resultId));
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
      const { taskId, name, currency } = c.req.valid("json");
      const uid = c.var.user.id;
      const now = new Date().toISOString();
      let task: TaskRow | null;
      if (taskId !== undefined) {
        task = await c.env.DB.prepare(
          "SELECT id, name, rate, currency FROM tasks WHERE id = ? AND user_id = ?",
        )
          .bind(taskId, uid)
          .first<TaskRow>();
        if (!task) return c.json({ error: "Task not found" }, 404);
      } else {
        // Find-or-create by name; the no-op update makes RETURNING yield the existing row too.
        task = await c.env.DB.prepare(
          `INSERT INTO tasks (user_id, name, currency, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, name) DO UPDATE SET name = excluded.name
           RETURNING id, name, rate, currency`,
        )
          .bind(uid, name!.trim(), currency ?? DEFAULT_CURRENCY, now)
          .first<TaskRow>();
      }
      const [, inserted] = await c.env.DB.batch<EntryRow>([
        c.env.DB.prepare("UPDATE entries SET stopped_at = ? WHERE user_id = ? AND stopped_at IS NULL").bind(
          now,
          uid,
        ),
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
