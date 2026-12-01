import type { MiddlewareHandler } from "hono";

/**
 * Adds a `Server-Timing` header (visible in browser devtools) with the request's total time and how many D1
 * calls it made and how long they took. Workers' clock only advances during I/O, so these numbers are
 * time spent waiting, which is what matters for latency.
 */
export const serverTiming = (): MiddlewareHandler<{ Bindings: { DB: D1Database } }> => async (c, next) => {
  const start = Date.now();
  const stats = { calls: 0, ms: 0 };
  c.env = { ...c.env, DB: instrument(c.env.DB, stats) };
  await next();
  const total = Date.now() - start;
  c.res.headers.append(
    "Server-Timing",
    `db;dur=${stats.ms};desc="${stats.calls} D1 calls", total;dur=${total}`,
  );
};

function timed<T>(stats: { calls: number; ms: number }, fn: () => Promise<T>): Promise<T> {
  const t = Date.now();
  stats.calls++;
  return fn().finally(() => (stats.ms += Date.now() - t));
}

function instrument(db: D1Database, stats: { calls: number; ms: number }): D1Database {
  // Statements stay real objects (batch() needs them); we only shadow their execute methods.
  const patch = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const s = stmt as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const m of ["first", "all", "run", "raw"]) {
      const orig = s[m].bind(stmt);
      s[m] = (...args: unknown[]) => timed(stats, () => orig(...args) as Promise<unknown>);
    }
    const bind = s.bind.bind(stmt);
    s.bind = (...args: unknown[]) => patch(bind(...args) as D1PreparedStatement);
    return stmt;
  };

  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => patch(target.prepare(sql));
      if (prop === "batch") return (stmts: D1PreparedStatement[]) => timed(stats, () => target.batch(stmts));
      if (prop === "exec") return (sql: string) => timed(stats, () => target.exec(sql));
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
