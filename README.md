# Krono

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

Format with `npm run format` (Prettier; CI fails on unformatted code). After changing an API route, run `npm run gen` to refresh `openapi.json` and the generated client.
After changing Better Auth plugins/options, run `npx tsx scripts/gen-auth-schema.ts` and put the SQL in a new migration.

## Deploy

Every push to `main` deploys to <https://app.usekrono.workers.dev> (Worker `app` in the **Krono** Cloudflare account) via GitHub Actions
([`.github/workflows/deploy.yml`](.github/workflows/deploy.yml)): typecheck → build → check the generated
API client is committed → apply D1 migrations (`krono` database) → `wrangler deploy`.

The workflow needs two repository secrets (Settings → Secrets and variables → Actions):

| Secret                 | What                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN` | Krono-account API token: the **Edit Cloudflare Workers** template plus **Account → D1 → Edit**    |
| `BETTER_AUTH_SECRET`   | Long random string (`openssl rand -base64 32`); signs sessions, so changing it signs everyone out |

The account id and D1 database id are in `wrangler.jsonc`. To deploy by hand instead, export
`CLOUDFLARE_API_TOKEN` and run `npm run deploy`; deployed secrets persist, so `BETTER_AUTH_SECRET` only needs
setting once (`npx wrangler secret put BETTER_AUTH_SECRET`) if CI has never deployed.

## API

Everything except `/api/auth/*` and `/api/openapi.json` needs a session cookie (401 otherwise).
Time is grouped by task name; the hourly rate and its currency belong to the task, so they apply to all of its
entries. Period totals are converted into the display currency chosen in the header.

Net earnings are estimated in the browser by `src/shared/tax.ts` (UK and US). Its rate tables are per tax year, so
add the new year's when it's published; until then the latest known year is used and the tooltip says so.

| Method           | Path                       |                                                                                                            |
| ---------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| GET              | `/api/timesheet?from=&to=` | Entries in `[from, to)` grouped by task, plus the running timer                                            |
| GET              | `/api/tasks`               | All tasks (used for name suggestions)                                                                      |
| GET              | `/api/rates?base=`         | Latest exchange rates (ECB reference rates via [Frankfurter](https://frankfurter.dev), cached 1h)          |
| GET, PUT, DELETE | `/api/tax-settings`        | Tax setup for the net earnings estimate                                                                    |
| PATCH            | `/api/tasks/{id}`          | Rename a task and/or set its hourly rate and currency; renaming onto an existing name merges the two       |
| POST             | `/api/entries/start`       | Start a timer by `taskId` or `name` (find-or-create, with `currency` for new tasks); stops any running one |
| POST             | `/api/entries/{id}/stop`   | Stop a timer                                                                                               |
| PATCH            | `/api/entries/{id}`        | Adjust start/stop times                                                                                    |
| DELETE           | `/api/entries/{id}`        | Delete an entry                                                                                            |

Set `BETTER_AUTH_URL` (e.g. `https://krono.example.com`) if the app is served from a custom domain or behind a proxy;
otherwise the request origin is used as the passkey relying party.
