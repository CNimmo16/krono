import { Hono } from "hono";
import { describeRoute, resolver, validator } from "hono-openapi";
import { z } from "zod";

export type Bindings = { DB: D1Database; ASSETS: Fetcher };

const Entry = z
  .object({
    id: z.number().int(),
    description: z.string(),
    rate: z.number().nullable().describe("Hourly rate; null when unbilled"),
    startedAt: z.string().describe("ISO 8601 timestamp"),
    stoppedAt: z.string().nullable().describe("ISO 8601 timestamp; null while running"),
  })
  .meta({ ref: "Entry" });

const StartEntry = z
  .object({
    description: z.string().max(500).default(""),
    rate: z.number().nonnegative().nullable().optional(),
  })
  .meta({ ref: "StartEntry" });

const UpdateEntry = z
  .object({
    description: z.string().max(500).optional(),
    rate: z.number().nonnegative().nullable().optional(),
    startedAt: z.iso.datetime().optional(),
    stoppedAt: z.iso.datetime().nullable().optional(),
  })
  .meta({ ref: "UpdateEntry" });

const ErrorBody = z.object({ error: z.string() }).meta({ ref: "Error" });
const IdParam = z.object({ id: z.coerce.number().int().positive() });

type Row = {
  id: number;
  description: string;
  rate: number | null;
  started_at: string;
  stopped_at: string | null;
};

const toEntry = (r: Row): z.infer<typeof Entry> => ({
  id: r.id,
  description: r.description,
  rate: r.rate,
  startedAt: r.started_at,
  stoppedAt: r.stopped_at,
});

const json = (schema: z.ZodType, description: string) => ({
  description,
  content: { "application/json": { schema: resolver(schema) } },
});
const notFound = json(ErrorBody, "Entry not found");

export const api = new Hono<{ Bindings: Bindings }>()
  .get(
    "/entries",
    describeRoute({
      operationId: "listEntries",
      tags: ["entries"],
      summary: "List time entries, newest first",
      responses: { 200: json(z.array(Entry), "Entries") },
    }),
    validator("query", z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) })),
    async (c) => {
      const { limit } = c.req.valid("query");
      const { results } = await c.env.DB.prepare(
        "SELECT * FROM entries ORDER BY started_at DESC LIMIT ?",
      )
        .bind(limit)
        .all<Row>();
      return c.json(results.map(toEntry));
    },
  )
  .post(
    "/entries/start",
    describeRoute({
      operationId: "startEntry",
      tags: ["entries"],
      summary: "Start a timer (stops any running timer first)",
      responses: { 201: json(Entry, "The new running entry") },
    }),
    validator("json", StartEntry),
    async (c) => {
      const { description, rate } = c.req.valid("json");
      const now = new Date().toISOString();
      const [, inserted] = await c.env.DB.batch<Row>([
        c.env.DB.prepare("UPDATE entries SET stopped_at = ? WHERE stopped_at IS NULL").bind(now),
        c.env.DB.prepare(
          "INSERT INTO entries (description, rate, started_at) VALUES (?, ?, ?) RETURNING *",
        ).bind(description.trim(), rate ?? null, now),
      ]);
      return c.json(toEntry(inserted.results[0]), 201);
    },
  )
  .post(
    "/entries/:id/stop",
    describeRoute({
      operationId: "stopEntry",
      tags: ["entries"],
      summary: "Stop a running timer",
      responses: { 200: json(Entry, "The stopped entry"), 404: notFound },
    }),
    validator("param", IdParam),
    async (c) => {
      const { id } = c.req.valid("param");
      const row = await c.env.DB.prepare(
        "UPDATE entries SET stopped_at = COALESCE(stopped_at, ?) WHERE id = ? RETURNING *",
      )
        .bind(new Date().toISOString(), id)
        .first<Row>();
      if (!row) return c.json({ error: "Entry not found" }, 404);
      return c.json(toEntry(row), 200);
    },
  )
  .patch(
    "/entries/:id",
    describeRoute({
      operationId: "updateEntry",
      tags: ["entries"],
      summary: "Edit an entry",
      responses: { 200: json(Entry, "The updated entry"), 404: notFound },
    }),
    validator("param", IdParam),
    validator("json", UpdateEntry),
    async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const columns = {
        description: body.description?.trim(),
        rate: body.rate,
        started_at: body.startedAt,
        stopped_at: body.stoppedAt,
      };
      const sets = Object.entries(columns).filter(([, v]) => v !== undefined);
      const stmt = sets.length
        ? c.env.DB.prepare(
            `UPDATE entries SET ${sets.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ? RETURNING *`,
          ).bind(...sets.map(([, v]) => v), id)
        : c.env.DB.prepare("SELECT * FROM entries WHERE id = ?").bind(id);
      const row = await stmt.first<Row>();
      if (!row) return c.json({ error: "Entry not found" }, 404);
      return c.json(toEntry(row), 200);
    },
  )
  .delete(
    "/entries/:id",
    describeRoute({
      operationId: "deleteEntry",
      tags: ["entries"],
      summary: "Delete an entry",
      responses: { 204: { description: "Deleted" }, 404: notFound },
    }),
    validator("param", IdParam),
    async (c) => {
      const { id } = c.req.valid("param");
      const { meta } = await c.env.DB.prepare("DELETE FROM entries WHERE id = ?").bind(id).run();
      if (!meta.changes) return c.json({ error: "Entry not found" }, 404);
      return c.body(null, 204);
    },
  );
