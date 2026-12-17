// Flags and segments in SQLite, with optimistic concurrency, an audit log of
// every change, and a feed of changes for the streaming endpoint.

import { DatabaseSync } from "node:sqlite";
import { evaluate, validateFlag, validateSegment, ValidationError, type Context, type Detail, type Flag, type Lookup, type Segment } from "./flag";

export class NotFoundError extends Error {}
/** The change would break another flag. */
export class ConflictError extends Error {}
/** The change was based on a version that is no longer current. */
export class StaleVersionError extends ConflictError {}

export type Change =
  | { kind: "flag"; key: string; data: Flag | null }
  | { kind: "segment"; key: string; data: Segment | null };

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  kind: "flag" | "segment";
  key: string;
  action: "create" | "update" | "delete";
  version: number;
  before: unknown;
  after: unknown;
}

export interface Snapshot {
  sequence: number;
  flags: Record<string, Flag>;
  segments: Record<string, Segment>;
}

export class Store implements Lookup {
  private readonly db: DatabaseSync;
  private readonly flags = new Map<string, Flag>();
  private readonly segments = new Map<string, Segment>();
  private readonly listeners = new Set<(change: Change, sequence: number) => void>();
  private sequence = 0;

  constructor(path = ":memory:", private readonly now: () => Date = () => new Date()) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS flags (key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS segments (key TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
        action TEXT NOT NULL, version INTEGER NOT NULL, before TEXT, after TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_by_key ON audit (kind, key, id);
    `);
    // Evaluation is hot and changes are rare, so everything is served from memory.
    for (const row of this.db.prepare("SELECT data FROM flags").all()) {
      const flag = JSON.parse(row.data as string) as Flag;
      this.flags.set(flag.key, flag);
    }
    for (const row of this.db.prepare("SELECT data FROM segments").all()) {
      const segment = JSON.parse(row.data as string) as Segment;
      this.segments.set(segment.key, segment);
    }
    this.sequence = Number(this.db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM audit").get()!.n);
  }

  flag(key: string): Flag | undefined {
    return this.flags.get(key);
  }

  segment(key: string): Segment | undefined {
    return this.segments.get(key);
  }

  listFlags(): Flag[] {
    return [...this.flags.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  listSegments(): Segment[] {
    return [...this.segments.values()].sort((a, b) => a.key.localeCompare(b.key));
  }

  snapshot(): Snapshot {
    return {
      sequence: this.sequence,
      flags: Object.fromEntries(this.flags),
      segments: Object.fromEntries(this.segments),
    };
  }

  /** Evaluates every flag for one user: what a page or app needs on load. */
  evaluateAll(context: Context): Record<string, Detail> {
    return Object.fromEntries(this.listFlags().map((flag) => [flag.key, evaluate(flag, context, this)]));
  }

  /**
   * Creates or replaces a flag. Pass the version you read as `expectedVersion`
   * (0 for "must not exist yet") and a concurrent edit gets a ConflictError
   * instead of being silently overwritten.
   */
  putFlag(key: string, input: unknown, actor: string, expectedVersion?: number): Flag {
    const clean = validateFlag(key, input);
    const before = this.flags.get(key);
    this.checkVersion(before?.version ?? 0, expectedVersion);

    for (const prerequisite of clean.prerequisites) {
      const other = this.flags.get(prerequisite.key);
      if (!other) throw new ValidationError(`prerequisite flag ${prerequisite.key} does not exist`);
      if (prerequisite.variation < 0 || prerequisite.variation >= other.variations.length) {
        throw new ValidationError(`prerequisite ${prerequisite.key} has no variation ${prerequisite.variation}`);
      }
    }
    const flag: Flag = { ...clean, version: (before?.version ?? 0) + 1 };
    const cycle = this.findCycle(flag);
    if (cycle) throw new ValidationError(`prerequisites would form a cycle: ${cycle.join(" -> ")}`);

    this.write("flag", key, before ?? null, flag, actor, () => {
      this.db.prepare("INSERT INTO flags (key, data) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET data = excluded.data").run(key, JSON.stringify(flag));
    });
    this.flags.set(key, flag);
    this.emit({ kind: "flag", key, data: flag });
    return flag;
  }

  deleteFlag(key: string, actor: string, expectedVersion?: number): void {
    const before = this.flags.get(key);
    if (!before) throw new NotFoundError(`flag ${key} does not exist`);
    this.checkVersion(before.version, expectedVersion);
    const dependents = this.listFlags().filter((f) => f.prerequisites.some((p) => p.key === key));
    if (dependents.length) throw new ConflictError(`flag ${key} is a prerequisite of ${dependents.map((f) => f.key).join(", ")}`);
    this.write("flag", key, before, null, actor, () => this.db.prepare("DELETE FROM flags WHERE key = ?").run(key));
    this.flags.delete(key);
    this.emit({ kind: "flag", key, data: null });
  }

  putSegment(key: string, input: unknown, actor: string, expectedVersion?: number): Segment {
    const clean = validateSegment(key, input);
    const before = this.segments.get(key);
    this.checkVersion(before?.version ?? 0, expectedVersion);
    const segment: Segment = { ...clean, version: (before?.version ?? 0) + 1 };
    this.write("segment", key, before ?? null, segment, actor, () => {
      this.db.prepare("INSERT INTO segments (key, data) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET data = excluded.data").run(key, JSON.stringify(segment));
    });
    this.segments.set(key, segment);
    this.emit({ kind: "segment", key, data: segment });
    return segment;
  }

  deleteSegment(key: string, actor: string, expectedVersion?: number): void {
    const before = this.segments.get(key);
    if (!before) throw new NotFoundError(`segment ${key} does not exist`);
    this.checkVersion(before.version, expectedVersion);
    this.write("segment", key, before, null, actor, () => this.db.prepare("DELETE FROM segments WHERE key = ?").run(key));
    this.segments.delete(key);
    this.emit({ kind: "segment", key, data: null });
  }

  audit(filter: { kind?: "flag" | "segment"; key?: string; limit?: number } = {}): AuditEntry[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.kind) {
      where.push("kind = ?");
      args.push(filter.kind);
    }
    if (filter.key) {
      where.push("key = ?");
      args.push(filter.key);
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const sql = `SELECT * FROM audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${limit}`;
    return this.db.prepare(sql).all(...args).map((row) => ({
      id: Number(row.id),
      at: row.at as string,
      actor: row.actor as string,
      kind: row.kind as "flag" | "segment",
      key: row.key as string,
      action: row.action as AuditEntry["action"],
      version: Number(row.version),
      before: row.before === null ? null : JSON.parse(row.before as string),
      after: row.after === null ? null : JSON.parse(row.after as string),
    }));
  }

  /** Calls `listener` after every change, with the sequence number of the change. */
  subscribe(listener: (change: Change, sequence: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.listeners.clear();
    this.db.close();
  }

  private checkVersion(current: number, expected: number | undefined): void {
    if (expected !== undefined && expected !== current) {
      throw new StaleVersionError(`expected version ${expected}, but the current version is ${current}`);
    }
  }

  /** Writes the row and its audit entry in one transaction. */
  private write(kind: "flag" | "segment", key: string, before: Flag | Segment | null, after: Flag | Segment | null, actor: string, apply: () => void): void {
    const action = before === null ? "create" : after === null ? "delete" : "update";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      apply();
      this.db
        .prepare("INSERT INTO audit (at, actor, kind, key, action, version, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(this.now().toISOString(), actor, kind, key, action, (after ?? before)!.version, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private emit(change: Change): void {
    this.sequence++;
    for (const listener of this.listeners) listener(change, this.sequence);
  }

  /** Depth-first search for a prerequisite cycle, with `flag` in place of its stored version. */
  private findCycle(flag: Flag): string[] | null {
    const get = (key: string) => (key === flag.key ? flag : this.flags.get(key));
    const visit = (key: string, path: string[]): string[] | null => {
      if (path.includes(key)) return [...path.slice(path.indexOf(key)), key];
      for (const p of get(key)?.prerequisites ?? []) {
        const found = visit(p.key, [...path, key]);
        if (found) return found;
      }
      return null;
    };
    return visit(flag.key, []);
  }
}
