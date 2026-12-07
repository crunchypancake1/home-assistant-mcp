CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  action TEXT NOT NULL,
  before TEXT,
  after TEXT,
  summary TEXT NOT NULL,
  revertible INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS changes_target ON changes (kind, target);
