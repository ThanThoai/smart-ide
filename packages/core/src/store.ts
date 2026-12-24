import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { chunkMarkdown } from "./chunker.js";
import { redactSecrets } from "./secrets.js";
import { ftsFold, slugify } from "./text.js";
import type { Diagnostic, Resource } from "./types.js";

export const SCHEMA_VERSION = "1";

/**
 * §5. `chunks_fts` stores its own (diacritic-folded) copy of the text keyed by
 * `chunks.rowid`, because `title` is not a column of `chunks`. `chunk_vec` is
 * created only once an embedding model is configured (§15.2).
 */
const DDL = `
CREATE TABLE IF NOT EXISTS documents(
  id TEXT PRIMARY KEY, type TEXT, scope TEXT, source TEXT, path TEXT, title TEXT,
  tags JSON, frontmatter JSON, content_hash TEXT, mtime INTEGER, status TEXT);
CREATE TABLE IF NOT EXISTS chunks(
  id TEXT PRIMARY KEY, doc_id TEXT, ordinal INT, heading_path TEXT, anchor TEXT,
  text TEXT, token_count INT, start_line INT, end_line INT);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text, heading_path, title, tokenize='unicode61 remove_diacritics 2');
CREATE TABLE IF NOT EXISTS links(src_doc TEXT, dst_doc TEXT, kind TEXT);
CREATE INDEX IF NOT EXISTS links_src ON links(src_doc);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
`;

/** Run `fn`, retrying for up to ~5s while another process holds the database lock. */
function retryBusy<T>(fn: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (e) {
      const code = String((e as { code?: string }).code ?? "");
      if (!code.startsWith("SQLITE_BUSY") || attempt >= 100) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export interface SyncStats {
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  chunks: number;
}

export class IndexStore {
  readonly db: Database.Database;

  constructor(readonly path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    // Several processes may open a brand-new index at the same moment (prompt hook, MCP servers,
    // CLI). Switching to WAL needs an exclusive lock that SQLite does not wait for, so retry.
    retryBusy(() => {
      if (this.db.pragma("journal_mode", { simple: true }) !== "wal") this.db.pragma("journal_mode = WAL");
      const v = this.tryMeta("schema_version");
      if (v && v !== SCHEMA_VERSION) this.dropAll();
      this.db.exec(DDL);
      this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
    });
  }

  close() {
    this.db.close();
  }

  private tryMeta(key: string): string | undefined {
    try {
      return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
    } catch {
      return undefined;
    }
  }

  private dropAll() {
    this.db.exec("DROP TABLE IF EXISTS documents; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS links; DROP TABLE IF EXISTS meta;");
  }

  rebuild() {
    this.dropAll();
    this.db.exec(DDL);
    this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
  }

  /** Incremental sync of registry resources into the index, keyed by content hash. */
  sync(resources: Resource[]): { stats: SyncStats; diagnostics: Diagnostic[] } {
    const stats: SyncStats = { added: 0, updated: 0, removed: 0, unchanged: 0, chunks: 0 };
    const diagnostics: Diagnostic[] = [];
    const selExisting = this.db.prepare("SELECT id, content_hash FROM documents");
    const del = this.deleter();
    const insDoc = this.db.prepare(
      `INSERT INTO documents(id, type, scope, source, path, title, tags, frontmatter, content_hash, mtime, status)
       VALUES (@id, @type, @scope, @source, @path, @title, @tags, @frontmatter, @hash, @mtime, @status)`,
    );
    const insChunk = this.db.prepare(
      `INSERT INTO chunks(id, doc_id, ordinal, heading_path, anchor, text, token_count, start_line, end_line)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insFts = this.db.prepare("INSERT INTO chunks_fts(rowid, text, heading_path, title) VALUES (?, ?, ?, ?)");
    const insLink = this.db.prepare("INSERT INTO links(src_doc, dst_doc, kind) VALUES (?, ?, ?)");

    const run = this.db.transaction(() => {
      // Read inside the write transaction: the prompt hook, every session's MCP server and the CLI
      // sync the same file, and a snapshot taken earlier would make two of them insert the same row.
      const existing = new Map((selExisting.all() as { id: string; content_hash: string }[]).map((r) => [r.id, r.content_hash]));
      const seen = new Set<string>();
      for (const r of resources) {
        seen.add(r.fullId);
        const indexed = indexableText(r);
        const hash = createHash("sha256").update(JSON.stringify([r.frontmatter, indexed, r.source, r.path])).digest("hex");
        const prev = existing.get(r.fullId);
        if (prev === hash) {
          stats.unchanged++;
          continue;
        }
        if (prev) {
          del(r.fullId);
          stats.updated++;
        } else stats.added++;

        const red = redactSecrets(indexed);
        if (red.found.length) {
          diagnostics.push({ path: r.path, severity: "warning", message: `đã che chuỗi giống secret trước khi index: ${red.found.join(", ")}` });
        }
        const status = typeof r.frontmatter.status === "string" ? r.frontmatter.status : "current";
        insDoc.run({
          id: r.fullId, type: r.type, scope: r.scope, source: r.source, path: r.path, title: r.title,
          tags: JSON.stringify(r.tags), frontmatter: JSON.stringify(r.frontmatter), hash, mtime: Math.round(r.mtime), status,
        });
        const chunks = chunkMarkdown(red.text, r.title, r.type === "knowledge" ? r.bodyStartLine : 1);
        for (const c of chunks) {
          const cid = `${r.fullId}#${c.ordinal}`;
          const info = insChunk.run(cid, r.fullId, c.ordinal, c.headingPath, c.heading ? slugify(c.heading) : null, c.text, c.tokenCount, c.startLine, c.endLine);
          insFts.run(info.lastInsertRowid, ftsFold(c.text), ftsFold(c.headingPath), ftsFold(r.title));
          stats.chunks++;
        }
        for (const [dst, kind] of extractLinks(r)) insLink.run(r.fullId, dst, kind);
      }
      for (const id of existing.keys()) {
        if (!seen.has(id)) {
          del(id);
          stats.removed++;
        }
      }
    });
    // IMMEDIATE takes the write lock up front (waiting on the busy timeout) instead of failing on upgrade.
    retryBusy(() => run.immediate());
    return { stats, diagnostics };
  }

  private deleter() {
    const rowids = this.db.prepare("SELECT rowid FROM chunks WHERE doc_id = ?").pluck();
    const delFts = this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
    const delChunks = this.db.prepare("DELETE FROM chunks WHERE doc_id = ?");
    const delDoc = this.db.prepare("DELETE FROM documents WHERE id = ?");
    const delLinks = this.db.prepare("DELETE FROM links WHERE src_doc = ?");
    return (docId: string) => {
      for (const rowid of rowids.all(docId)) delFts.run(rowid);
      delChunks.run(docId);
      delLinks.run(docId);
      delDoc.run(docId);
    };
  }

  counts(): Record<string, number> {
    const rows = this.db.prepare("SELECT type, COUNT(*) AS n FROM documents GROUP BY type").all() as { type: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.type, r.n]));
  }
}

/** Skills and playbooks are indexed by name + description + body (§5). */
function indexableText(r: Resource): string {
  if (r.type === "knowledge") return r.body;
  const desc = typeof r.frontmatter.description === "string" ? r.frontmatter.description : "";
  return `# ${r.title}\n\n${desc}\n\n${r.body}`;
}

function extractLinks(r: Resource): [string, string][] {
  const out: [string, string][] = [];
  for (const m of r.body.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) out.push([`knowledge:${m[1]!.trim()}`, "wikilink"]);
  for (const g of (r.frontmatter.applies_to as string[] | undefined) ?? []) out.push([g, "applies_to"]);
  if (r.type === "agent") for (const s of (r.frontmatter.skills as string[] | undefined) ?? []) out.push([`skill:${s}`, "skill_ref"]);
  return out;
}
