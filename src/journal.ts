export interface NewChange {
  kind: string;
  target: string;
  action: "create" | "update" | "remove" | "revert";
  before?: unknown;
  after?: unknown;
  summary: string;
  revertible?: boolean;
}

export interface Change {
  id: number;
  at: string;
  kind: string;
  target: string;
  action: string;
  before: unknown;
  after: unknown;
  summary: string;
  revertible: boolean;
}

export interface ChangeFilter {
  kind?: string;
  target?: string;
  limit?: number;
}

export interface Journal {
  record(change: NewChange): Promise<number>;
  list(filter?: ChangeFilter): Promise<Change[]>;
  get(id: number): Promise<Change | null>;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

const clampLimit = (limit?: number) => Math.max(1, Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT));

function parse(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

interface Row {
  id: number;
  at: string;
  kind: string;
  target: string;
  action: string;
  before: string | null;
  after: string | null;
  summary: string;
  revertible: number;
}

const toChange = (row: Row): Change => ({
  id: row.id,
  at: row.at,
  kind: row.kind,
  target: row.target,
  action: row.action,
  before: parse(row.before),
  after: parse(row.after),
  summary: row.summary,
  revertible: row.revertible === 1,
});

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS changes (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, action TEXT NOT NULL, before TEXT, after TEXT, summary TEXT NOT NULL, revertible INTEGER NOT NULL DEFAULT 1)",
  "CREATE INDEX IF NOT EXISTS changes_target ON changes (kind, target)",
];

const ready = new WeakSet<object>();

export class D1Journal implements Journal {
  constructor(private readonly db: D1Database) {}

  private async init(): Promise<void> {
    if (ready.has(this.db)) return;
    await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
    ready.add(this.db);
  }

  async record(change: NewChange): Promise<number> {
    await this.init();
    const result = await this.db
      .prepare("INSERT INTO changes (at, kind, target, action, before, after, summary, revertible) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(
        new Date().toISOString(),
        change.kind,
        change.target,
        change.action,
        change.before === undefined ? null : JSON.stringify(change.before),
        change.after === undefined ? null : JSON.stringify(change.after),
        change.summary,
        change.revertible === false ? 0 : 1,
      )
      .run();
    return Number(result.meta.last_row_id);
  }

  async list(filter: ChangeFilter = {}): Promise<Change[]> {
    await this.init();
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.kind) {
      where.push("kind = ?");
      args.push(filter.kind);
    }
    if (filter.target) {
      where.push("target = ?");
      args.push(filter.target);
    }
    const sql = `SELECT * FROM changes ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    const { results } = await this.db.prepare(sql).bind(...args, clampLimit(filter.limit)).all<Row>();
    return results.map(toChange);
  }

  async get(id: number): Promise<Change | null> {
    await this.init();
    const row = await this.db.prepare("SELECT * FROM changes WHERE id = ?").bind(id).first<Row>();
    return row ? toChange(row) : null;
  }
}

export class MemoryJournal implements Journal {
  private readonly rows: Change[] = [];

  async record(change: NewChange): Promise<number> {
    const id = this.rows.length + 1;
    this.rows.push({
      id,
      at: new Date().toISOString(),
      kind: change.kind,
      target: change.target,
      action: change.action,
      before: change.before === undefined ? null : structuredClone(change.before),
      after: change.after === undefined ? null : structuredClone(change.after),
      summary: change.summary,
      revertible: change.revertible !== false,
    });
    return id;
  }

  async list(filter: ChangeFilter = {}): Promise<Change[]> {
    return this.rows
      .filter((c) => (!filter.kind || c.kind === filter.kind) && (!filter.target || c.target === filter.target))
      .reverse()
      .slice(0, clampLimit(filter.limit));
  }

  async get(id: number): Promise<Change | null> {
    return this.rows.find((c) => c.id === id) ?? null;
  }
}
