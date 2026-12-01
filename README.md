# Clockd

A tiny time tracker: type a task, hit **Start**, hit **Stop**. Each entry can carry an hourly rate.

One Cloudflare Worker serves everything:

- `src/worker/` – [Hono](https://hono.dev) REST API under `/api`, backed by D1. Routes are described with
  `hono-openapi` + Zod; the spec is served at `/api/openapi.json`.
- `src/client/` – React SPA (Vite). The Worker hands every non-`/api` request to the static assets binding.
- `src/client/api/` – **generated** by `@hey-api/openapi-ts` (fetch client + TanStack Query options) from `openapi.json`.

## Develop

```bash
npm install
npm run db:migrate:local   # create the local D1 tables
npm run build              # regenerate openapi.json + client, build the SPA
npm run dev:worker         # full app on http://localhost:8787
npm run dev                # optional: Vite with HMR on :5173, proxying /api to :8787
```

After changing an API route, run `npm run gen` to refresh `openapi.json` and the generated client.

## Deploy

```bash
npx wrangler d1 create clockd   # once; paste the database_id into wrangler.jsonc
npm run deploy                  # build, apply D1 migrations remotely, wrangler deploy
```

## API

| Method | Path | |
| --- | --- | --- |
| GET | `/api/entries` | List entries, newest first |
| POST | `/api/entries/start` | Start a timer (`{ description, rate? }`); stops any running one |
| POST | `/api/entries/{id}/stop` | Stop a timer |
| PATCH | `/api/entries/{id}` | Edit description, rate, start/stop times |
| DELETE | `/api/entries/{id}` | Delete |
