// Writes the OpenAPI document for the Hono app to openapi.json (consumed by @hey-api/openapi-ts).
import { writeFileSync } from "node:fs";
import { generateSpecs } from "hono-openapi";
import { app, openApiDocumentation } from "../src/worker/index";

const spec = await generateSpecs(app, {
  documentation: openApiDocumentation,
  exclude: ["/api/openapi.json", /^\/api\/auth\//],
});
writeFileSync(new URL("../openapi.json", import.meta.url), JSON.stringify(spec, null, 2) + "\n");
console.log("wrote openapi.json");
