CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  description TEXT NOT NULL DEFAULT '',
  rate REAL,
  started_at TEXT NOT NULL,
  stopped_at TEXT
);

CREATE INDEX idx_entries_started_at ON entries (started_at DESC);
CREATE INDEX idx_entries_running ON entries (stopped_at) WHERE stopped_at IS NULL;
