# Clockd

A tiny time tracker: type a task, hit **Start**, then stop it from its group. Time is shown for today, this week
(the default), this month or a custom range, grouped by task, and each task can carry an hourly rate.
Accounts use passkeys only (no passwords), via [Better Auth](https://better-auth.com).

One Cloudflare Worker serves everything:

- `src/worker/` – [Hono](https://hono.dev) REST API under `/api`, backed by D1. Routes are described with
  `hono-openapi` + Zod; the spec is served at `/api/openapi.json`. Entries are scoped to the signed-in user.
- `src/worker/auth.ts` – Better Auth on D1 at `/api/auth/*` with the passkey plugin. Sign-up is passkey-first:
  the email is sent as the registration `context`, and the user is created once the passkey verifies.
- `src/client/` – React SPA (Vite). The Worker hands every non-`/api` request to the static assets binding.
- `src/client/api/` – **generated** by `@hey-api/openapi-ts` (fetch client + TanStack Query options) from `openapi.json`.

## Develop

```bash
npm install
cp .dev.vars.example .dev.vars   # then set BETTER_AUTH_SECRET (openssl rand -base64 32)
npm run db:migrate:local   # create the local D1 tables
npm run build              # regenerate openapi.json + client, build the SPA
npm run dev:worker         # full app on http://localhost:8787
npm run dev                # optional: Vite with HMR on :5173, proxying /api to :8787
```

After changing an API route, run `npm run gen` to refresh `openapi.json` and the generated client.
After changing Better Auth plugins/options, run `npx tsx scripts/gen-auth-schema.ts` and put the SQL in a new migration.

## Deploy

```bash
npx wrangler d1 create clockd   # once; paste the database_id into wrangler.jsonc
npx wrangler secret put BETTER_AUTH_SECRET   # once; a long random string
npm run deploy                  # build, apply D1 migrations remotely, wrangler deploy
```

## API

Everything except `/api/auth/*` and `/api/openapi.json` needs a session cookie (401 otherwise).
Time is grouped by task name; the hourly rate belongs to the task, so it applies to all of its entries.

| Method | Path | |
| --- | --- | --- |
| GET | `/api/timesheet?from=&to=` | Entries in `[from, to)` grouped by task, plus the running timer |
| GET | `/api/tasks` | All tasks (used for name suggestions) |
| PATCH | `/api/tasks/{id}` | Rename a task and/or set its hourly rate; renaming onto an existing name merges the two |
| POST | `/api/entries/start` | Start a timer by `taskId` or `name` (find-or-create); stops any running one |
| POST | `/api/entries/{id}/stop` | Stop a timer |
| PATCH | `/api/entries/{id}` | Adjust start/stop times |
| DELETE | `/api/entries/{id}` | Delete an entry |

Set `BETTER_AUTH_URL` (e.g. `https://clockd.example.com`) if the app is served from a custom domain or behind a proxy;
otherwise the request origin is used as the passkey relying party.
