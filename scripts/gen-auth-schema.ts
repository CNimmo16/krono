// Prints the SQL Better Auth needs for our auth options (against an empty SQLite DB),
// so it can be pasted into a D1 migration. Usage: npx tsx scripts/gen-auth-schema.ts
import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { authOptions } from "../src/worker/auth";

const { compileMigrations } = await getMigrations({
  ...authOptions("http://localhost:8787"),
  database: new DatabaseSync(":memory:"),
});
console.log(await compileMigrations());
