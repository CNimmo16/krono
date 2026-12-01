// Stand-in for optional peer deps of @standard-community/* (Zod v3 / zod-openapi fallbacks)
// that we don't install. Their `importIfInstalled` catches this and uses Zod v4's own JSON Schema.
throw new Error("Optional dependency not installed");
