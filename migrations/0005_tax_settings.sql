-- Each user's tax setup for the net earnings estimate, as JSON (validated by the API; see src/shared/tax.ts).
CREATE TABLE tax_settings (
  user_id TEXT PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  settings TEXT NOT NULL
);
