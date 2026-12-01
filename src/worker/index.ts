import { Hono } from "hono";
import { openAPIRouteHandler } from "hono-openapi";
import { api, type AppEnv } from "./api";

export const openApiDocumentation = {
  info: { title: "Clockd API", version: "1.0.0", description: "Simple time tracking" },
};

const app = new Hono<AppEnv>();

app.route("/api", api);
app.get("/api/openapi.json", openAPIRouteHandler(app, { documentation: openApiDocumentation, exclude: [/^\/api\/auth\//] }));
app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

// Everything else is the React SPA, served from the static assets binding
// (unknown paths fall back to index.html via not_found_handling).
app.get("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export { app };
export default app;
