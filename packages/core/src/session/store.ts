import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { slugify } from "../text.js";
import type { SessionEvent } from "../runtime.js";

/**
 * §7.5 states. `idle` = the CLI finished a turn without changes to review;
 * `sleeping` = the process ended but the CLI session can be resumed.
 */
export type SessionState = "running" | "blocked" | "idle" | "review" | "sleeping" | "done" | "failed";
export type SessionMode = "terminal" | "headless";
export type SessionOutcome = "merged" | "pr" | "discarded";

export interface SessionRecord {
  id: string;
  title: string;
  agent: string;
  cli: string;
  mode: SessionMode;
  isolation: "worktree" | "none";
  state: SessionState;
  /** Smart workspace root (where `.smart/` lives). */
  root: string;
  /** Where the CLI runs: the worktree, or the workspace for `isolation: none`. */
  cwd: string;
  repoRoot?: string;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
  /** The CLI's own session id, used for resume (§7.1 `backend_session`). */
  nativeId?: string;
  /** Whether the CLI has started at least once (decides start vs resume). */
  started?: boolean;
  prompt?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
  outcome?: SessionOutcome;
  prUrl?: string;
  usage?: { input: number; output: number; cached?: number; costUsd?: number };
  /** Playbook run this session belongs to (§8). */
  runId?: string;
  step?: string;
  /** Another session owns the worktree this one runs in (playbook steps share one worktree). */
  sharesWorktreeOf?: string;
}

/** `SMART_HOME` (default `~/.smart`): worktrees, daemon socket, logs. */
export function smartHome(): string {
  return process.env.SMART_HOME ?? join(homedir(), ".smart");
}

export function newSessionId(title: string): string {
  const slug = slugify(title).slice(0, 32).replace(/-+$/, "") || "session";
  return `${slug}-${randomBytes(2).toString("hex")}`;
}

/** Session records in `<root>/.smart/.runs/<id>.json`, events in `<id>.events.jsonl`. */
export class SessionStore {
  readonly dir: string;

  constructor(readonly root: string) {
    this.dir = join(root, ".smart", ".runs");
  }

  /** Per-session scratch dir for generated CLI files (MCP config, settings). */
  runDir(id: string): string {
    const d = join(this.dir, id);
    mkdirSync(d, { recursive: true });
    return d;
  }

  /** Write through a temp file unique to this writer, so concurrent writers never share one. */
  private writeAtomic(p: string, data: string) {
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, data);
    renameSync(tmp, p);
  }

  /**
   * Serialise read-modify-write on one session across processes (CLI, hooks, smartd, MCP servers)
   * with a lock directory. Hooks must never fail or hang, so after 2s the update goes ahead
   * unlocked, and a lock older than 10s (its owner died) is taken over.
   */
  private withLock<T>(id: string, fn: () => T): T {
    mkdirSync(this.dir, { recursive: true });
    const lock = join(this.dir, `${id}.lock`);
    const deadline = Date.now() + 2000;
    let held = false;
    while (!held) {
      try {
        mkdirSync(lock);
        held = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 10_000) {
            rmdirSync(lock);
            continue;
          }
        } catch {
          continue; // released between mkdir and stat
        }
        if (Date.now() > deadline) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      return fn();
    } finally {
      if (held) {
        try {
          rmdirSync(lock);
        } catch {
          /* taken over as stale */
        }
      }
    }
  }

  save(rec: SessionRecord): SessionRecord {
    mkdirSync(this.dir, { recursive: true });
    rec.updatedAt = new Date().toISOString();
    this.writeAtomic(join(this.dir, `${rec.id}.json`), JSON.stringify(rec, null, 2));
    return rec;
  }

  get(id: string): SessionRecord | undefined {
    const p = join(this.dir, `${id}.json`);
    if (!existsSync(p)) return undefined;
    return JSON.parse(readFileSync(p, "utf8")) as SessionRecord;
  }

  /** Exact id, or a unique prefix. */
  resolve(idOrPrefix: string): SessionRecord {
    if (!idOrPrefix) throw new Error("Thiếu id session.");
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    const hits = this.list().filter((s) => s.id.startsWith(idOrPrefix));
    if (hits.length === 1) return hits[0]!;
    throw new Error(hits.length ? `"${idOrPrefix}" khớp nhiều session: ${hits.map((h) => h.id).join(", ")}` : `Không có session "${idOrPrefix}".`);
  }

  list(): SessionRecord[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      // `<id>.outputs.json` (set_output) lives next to the records and is not one.
      .filter((f) => f.endsWith(".json") && !f.endsWith(".outputs.json"))
      .map((f) => JSON.parse(readFileSync(join(this.dir, f), "utf8")) as SessionRecord)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  update(id: string, patch: Partial<SessionRecord>): SessionRecord {
    return this.withLock(id, () => {
      const rec = this.get(id);
      if (!rec) throw new Error(`Không có session "${id}".`);
      return this.save({ ...rec, ...patch });
    });
  }

  /** Outputs set by the agent through the MCP tool `set_output` (§8). */
  outputs(id: string): Record<string, unknown> {
    const p = join(this.dir, `${id}.outputs.json`);
    if (!existsSync(p)) return {};
    try {
      return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  setOutput(id: string, key: string, value: unknown) {
    this.withLock(`${id}.outputs`, () => {
      const cur = this.outputs(id);
      cur[key] = value;
      this.writeAtomic(join(this.dir, `${id}.outputs.json`), JSON.stringify(cur, null, 2));
    });
  }

  appendEvent(id: string, ev: SessionEvent) {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(join(this.dir, `${id}.events.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...ev }) + "\n");
  }

  events(id: string): (SessionEvent & { at: string })[] {
    const p = join(this.dir, `${id}.events.jsonl`);
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }
}
