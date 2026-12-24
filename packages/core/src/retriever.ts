import picomatch from "picomatch";
import type { IndexStore } from "./store.js";
import { ftsFold } from "./text.js";
import type { ResourceType, Scope } from "./types.js";

export interface SearchOptions {
  k?: number;
  types?: ResourceType[];
  /** Keep only documents having at least one of these tags. */
  tags?: string[];
  excludeTags?: string[];
  scopes?: Scope[];
  /** Keep only these source collections (§4.6). */
  sources?: string[];
  excludeSources?: string[];
  /** Auto-inject mode drops deprecated documents (§4.5). */
  excludeDeprecated?: boolean;
  /** Workspace-relative paths of open/edited files, for the `applies_to` boost. */
  activeFiles?: string[];
  now?: number;
}

export interface SearchResult {
  chunk_id: string;
  doc_id: string;
  type: ResourceType;
  source: string;
  title: string;
  heading_path: string;
  text: string;
  score: number;
  status: string;
  path: string;
  start_line: number;
  end_line: number;
  citation: string;
}

/** Optional dense retriever; plugged in once an embedding model is chosen (§15.2). */
export interface VectorSearcher {
  search(query: string, limit: number): { chunkRowid: number }[];
}

const CANDIDATES = 30;
const RRF_K = 60;
const APPLIES_TO_BOOST = 1.5;
const RECENT_BOOST = 1.1;
const RECENT_MS = 30 * 24 * 3600 * 1000;
const LINKED_BOOST = 1.2;

interface Row {
  rowid: number;
  chunk_id: string;
  doc_id: string;
  type: ResourceType;
  scope: Scope;
  source: string;
  title: string;
  heading_path: string;
  anchor: string | null;
  text: string;
  status: string;
  path: string;
  start_line: number;
  end_line: number;
  tags: string;
  frontmatter: string;
  mtime: number;
}

const CITE_PREFIX: Record<ResourceType, string> = { knowledge: "kb", skill: "skill", playbook: "playbook", agent: "agent" };

export function citationFor(type: ResourceType, docId: string, anchor: string | null): string {
  const id = docId.slice(docId.indexOf("/") + 1);
  return `[${CITE_PREFIX[type]}:${id}${anchor ? `#${anchor}` : ""}]`;
}

/** Turn free text into an FTS5 OR-query of quoted terms (no FTS syntax leaks through). */
export function toFtsQuery(query: string): string | null {
  const terms = ftsFold(query)
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length > 0);
  if (!terms.length) return null;
  return [...new Set(terms)].map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

export class Retriever {
  constructor(
    private readonly store: IndexStore,
    private readonly vector?: VectorSearcher,
    /** `retrieval` of config.yaml (§5); read per search so a config reload applies. */
    private readonly config?: () => { k?: number; rrf_k?: number } | undefined,
  ) {}

  search(query: string, opts: SearchOptions = {}): SearchResult[] {
    const cfg = this.config?.();
    const k = opts.k ?? cfg?.k ?? 6;
    const rrfK = cfg?.rrf_k ?? RRF_K;
    const lists: number[][] = [];
    const rows = new Map<number, Row>();

    const fts = toFtsQuery(query);
    if (fts) {
      const stmt = this.store.db
        .prepare(
          `SELECT c.rowid AS rowid, c.id AS chunk_id, c.doc_id, d.type, d.scope, d.source, d.title, c.heading_path, c.anchor,
                  c.text, d.status, d.path, c.start_line, c.end_line, d.tags, d.frontmatter, d.mtime
           FROM chunks_fts f JOIN chunks c ON c.rowid = f.rowid JOIN documents d ON d.id = c.doc_id
           WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts, 1.0, 2.0, 2.0)`,
        );
      // Walk the ranking until enough rows pass the filters. A fixed LIMIT before filtering would
      // return nothing to an agent whose tags/sources only match rows ranked below the cut-off.
      const kept: Row[] = [];
      for (const r of stmt.iterate(fts) as IterableIterator<Row>) {
        if (!this.passes(r, opts)) continue;
        kept.push(r);
        if (kept.length >= CANDIDATES) break;
      }
      kept.forEach((r) => rows.set(r.rowid, r));
      lists.push(kept.map((r) => r.rowid));
    }
    if (this.vector) {
      const ids = this.vector.search(query, CANDIDATES * 4).map((v) => v.chunkRowid);
      const fetch = this.store.db.prepare(
        `SELECT c.rowid AS rowid, c.id AS chunk_id, c.doc_id, d.type, d.scope, d.source, d.title, c.heading_path, c.anchor,
                c.text, d.status, d.path, c.start_line, c.end_line, d.tags, d.frontmatter, d.mtime
         FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE c.rowid = ?`,
      );
      const kept: number[] = [];
      for (const id of ids) {
        const r = (rows.get(id) ?? fetch.get(id)) as Row | undefined;
        if (r && this.passes(r, opts)) {
          rows.set(id, r);
          kept.push(id);
          if (kept.length >= CANDIDATES) break;
        }
      }
      lists.push(kept);
    }

    // Reciprocal rank fusion.
    const fused = new Map<number, number>();
    for (const list of lists) list.forEach((id, rank) => fused.set(id, (fused.get(id) ?? 0) + 1 / (rrfK + rank + 1)));

    // Boosts (§6.1).
    const now = opts.now ?? Date.now();
    const active = (opts.activeFiles ?? []).map((f) => f.replace(/\\/g, "/"));
    const scored = [...fused.entries()].map(([id, score]) => {
      const r = rows.get(id)!;
      const fm = JSON.parse(r.frontmatter) as Record<string, unknown>;
      const globs = (fm.applies_to as string[] | undefined) ?? [];
      if (active.length && globs.length && active.some((f) => picomatch.isMatch(f, globs, { dot: true }))) score *= APPLIES_TO_BOOST;
      const updated = typeof fm.updated === "string" ? Date.parse(fm.updated) : r.mtime;
      if (Number.isFinite(updated) && now - updated < RECENT_MS) score *= RECENT_BOOST;
      return { r, score };
    });
    scored.sort((a, b) => b.score - a.score);
    const top = scored[0];
    if (top) {
      const linked = new Set(
        (this.store.db.prepare("SELECT dst_doc FROM links WHERE src_doc = ? AND kind = 'wikilink'").pluck().all(top.r.doc_id) as string[]).map(
          (d) => d.slice(d.indexOf(":") + 1),
        ),
      );
      for (const s of scored.slice(1)) {
        const short = s.r.doc_id.slice(s.r.doc_id.indexOf("/") + 1);
        // RRF scores are close together, so cap the boost: a linked doc never overtakes the doc linking to it.
        if (s.r.type === "knowledge" && linked.has(short)) s.score = Math.min(s.score * LINKED_BOOST, top.score * 0.999);
      }
      scored.sort((a, b) => b.score - a.score);
    }

    return scored.slice(0, k).map(({ r, score }) => ({
      chunk_id: r.chunk_id,
      doc_id: r.doc_id,
      type: r.type,
      source: r.source,
      title: r.title,
      heading_path: r.heading_path,
      text: r.text,
      score: Number(score.toFixed(6)),
      status: r.status,
      path: r.path,
      start_line: r.start_line,
      end_line: r.end_line,
      citation: citationFor(r.type, r.doc_id, r.anchor),
    }));
  }

  private passes(r: Row, o: SearchOptions): boolean {
    if (o.types && !o.types.includes(r.type)) return false;
    if (o.scopes && !o.scopes.includes(r.scope)) return false;
    if (o.sources && !o.sources.includes(r.source)) return false;
    if (o.excludeSources?.includes(r.source)) return false;
    if (o.excludeDeprecated && r.status === "deprecated") return false;
    if (o.tags?.length || o.excludeTags?.length) {
      const tags = JSON.parse(r.tags) as string[];
      if (o.tags?.length && !tags.some((t) => o.tags!.includes(t))) return false;
      if (o.excludeTags?.some((t) => tags.includes(t))) return false;
    }
    return true;
  }
}
