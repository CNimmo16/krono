-- Entries are grouped by task name, and the hourly rate now lives on the task (one rate per group).
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  name TEXT NOT NULL,
  rate REAL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_tasks_user_name ON tasks (user_id, name);

-- One task per (user, description); its rate is the rate of that description's most recent entry.
INSERT INTO tasks (user_id, name, rate, created_at)
SELECT
  e.user_id,
  e.description,
  (SELECT e2.rate FROM entries e2
    WHERE e2.user_id = e.user_id AND e2.description = e.description
    ORDER BY e2.started_at DESC LIMIT 1),
  MIN(e.started_at)
FROM entries e
WHERE e.user_id IS NOT NULL
GROUP BY e.user_id, e.description;

ALTER TABLE entries ADD COLUMN task_id INTEGER REFERENCES tasks (id) ON DELETE CASCADE;
UPDATE entries SET task_id = (
  SELECT t.id FROM tasks t WHERE t.user_id = entries.user_id AND t.name = entries.description
);
CREATE INDEX idx_entries_task ON entries (task_id);

ALTER TABLE entries DROP COLUMN description;
ALTER TABLE entries DROP COLUMN rate;
