import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { AgentFrontmatter } from "@smart-ide/schemas";
import { buildKnowledgeBlock } from "./context.js";
import { parsePlaybookBody, type ParsedPlaybookBody } from "./playbook.js";
import { Registry, type RegistryOptions } from "./registry.js";
import { Retriever, type SearchOptions, type SearchResult } from "./retriever.js";
import { IndexStore, type SyncStats } from "./store.js";
import { slugify } from "./text.js";
import type { Diagnostic, Resource } from "./types.js";

export interface WorkspaceOptions extends RegistryOptions {
  /** Index file; default `<root>/.smart/.index/index.db`. */
  dbPath?: string;
}

/** Walk up from `start` to the nearest directory containing `.smart/`. */
export function findWorkspaceRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".smart"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/** Facade over registry + index + retriever used by the CLI and MCP server. */
export class SmartWorkspace {
  readonly registry: Registry;
  readonly store: IndexStore;
  readonly retriever: Retriever;
  lastSync?: SyncStats;
  private syncDiagnostics: Diagnostic[] = [];

  private constructor(readonly root: string, opts: WorkspaceOptions) {
    this.registry = new Registry(root, opts);
    this.store = new IndexStore(opts.dbPath ?? join(root, ".smart", ".index", "index.db"));
    this.retriever = new Retriever(this.store, undefined, () => this.registry.config.retrieval);
  }

  static open(root: string, opts: WorkspaceOptions = {}): SmartWorkspace {
    const ws = new SmartWorkspace(resolve(root), opts);
    ws.refresh();
    return ws;
  }

  /** Reload `.smart/` and incrementally update the index. */
  refresh(opts: { rebuild?: boolean } = {}): SyncStats {
    this.registry.load();
    if (opts.rebuild) this.store.rebuild();
    const indexable = this.registry.resources.filter((r) => r.type !== "agent");
    const { stats, diagnostics } = this.store.sync(indexable);
    this.lastSync = stats;
    this.syncDiagnostics = diagnostics;
    return stats;
  }

  get diagnostics(): Diagnostic[] {
    return [...this.registry.diagnostics, ...this.syncDiagnostics];
  }

  close() {
    this.store.close();
  }

  search(query: string, opts: SearchOptions = {}): SearchResult[] {
    const activeFiles = opts.activeFiles?.map((f) => this.toWorkspacePath(f));
    return this.retriever.search(query, { ...opts, activeFiles });
  }

  /** Search options implied by an agent's frontmatter (§4.2 `knowledge`, §4.6 `sources`). */
  agentFilter(agentId: string, mode: "search" | "auto"): SearchOptions {
    const agent = this.registry.get("agent", agentId);
    if (!agent) throw new Error(`agent "${agentId}" không tồn tại`);
    const fm = agent.frontmatter as AgentFrontmatter;
    const opts: SearchOptions = {};
    if (fm.knowledge?.include_tags?.length) opts.tags = fm.knowledge.include_tags;
    if (fm.knowledge?.exclude_tags?.length) opts.excludeTags = fm.knowledge.exclude_tags;
    const access = this.sourceAccess(fm);
    const denied = Object.entries(access)
      .filter(([, a]) => a === "none" || (mode === "auto" && a === "search"))
      .map(([s]) => s);
    if (denied.length) opts.excludeSources = denied;
    if (mode === "auto") {
      opts.excludeDeprecated = true;
      opts.k = fm.knowledge?.auto_inject?.k ?? 6;
    }
    return opts;
  }

  /**
   * Effective access per source. Groups (§4.6) expand to their members; external
   * sources default to search-only (§12).
   */
  sourceAccess(fm: Pick<AgentFrontmatter, "sources">): Record<string, "auto" | "search" | "none"> {
    const out: Record<string, "auto" | "search" | "none"> = {};
    const collections = this.registry.config.sources ?? {};
    for (const [name, c] of Object.entries(collections)) if (c.trust === "external") out[name] = "search";
    for (const [key, a] of Object.entries(fm.sources ?? {})) {
      const members = Object.entries(collections).filter(([, c]) => c.group === key).map(([n]) => n);
      for (const m of members.length ? members : [key]) out[m] = a;
    }
    return out;
  }

  /** §6.2 auto-inject block for a prompt (used by `smart context`). */
  autoInject(prompt: string, opts: { agentId?: string; activeFiles?: string[]; maxTokens?: number } = {}): string {
    let filter: SearchOptions = { excludeDeprecated: true, k: 6 };
    let maxTokens = opts.maxTokens ?? 3000;
    if (opts.agentId) {
      const agent = this.registry.get("agent", opts.agentId);
      const ai = (agent?.frontmatter as AgentFrontmatter | undefined)?.knowledge?.auto_inject;
      if (ai && ai.enabled === false) return "";
      filter = this.agentFilter(opts.agentId, "auto");
      maxTokens = opts.maxTokens ?? ai?.max_tokens ?? 3000;
    }
    const results = this.search(prompt, { ...filter, types: ["knowledge"], activeFiles: opts.activeFiles });
    return buildKnowledgeBlock(results, maxTokens);
  }

  /** Full text of a knowledge document, or one section by heading text or slug (`read_knowledge`). */
  readKnowledge(id: string, section?: string): { resource: Resource; text: string } {
    const r = this.registry.get("knowledge", id.replace(/^kb:/, "").replace(/#.*$/, ""));
    if (!r) throw new Error(`không tìm thấy tri thức "${id}"`);
    const want = section ?? (id.includes("#") ? id.slice(id.indexOf("#") + 1) : undefined);
    if (!want) return { resource: r, text: r.body.trim() };
    const lines = r.body.split(/\r?\n/);
    const target = slugify(want);
    let start = -1;
    let level = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]!);
      if (!m) continue;
      if (start < 0 && slugify(m[2]!) === target) {
        start = i;
        level = m[1]!.length;
      } else if (start >= 0 && m[1]!.length <= level) {
        return { resource: r, text: lines.slice(start, i).join("\n").trim() };
      }
    }
    if (start < 0) throw new Error(`không có mục "${want}" trong ${r.fullId}`);
    return { resource: r, text: lines.slice(start).join("\n").trim() };
  }

  skillFile(name: string, path: string): string {
    const skill = this.registry.get("skill", name);
    if (!skill) throw new Error(`skill "${name}" không tồn tại`);
    const dir = dirname(skill.path);
    const target = resolve(dir, path);
    const rel = relative(dir, target);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("đường dẫn nằm ngoài thư mục skill");
    }
    if (!existsSync(target)) throw new Error(`không có file "${path}" trong skill "${name}"`);
    return readFileSync(target, "utf8");
  }

  playbook(id: string): { resource: Resource; parsed: ParsedPlaybookBody } {
    const r = this.registry.get("playbook", id);
    if (!r) throw new Error(`playbook "${id}" không tồn tại`);
    return { resource: r, parsed: parsePlaybookBody(r.body, r.path, r.bodyStartLine) };
  }

  private toWorkspacePath(f: string): string {
    const abs = resolve(this.root, f);
    const rel = relative(this.root, abs);
    return (rel.startsWith("..") ? f : rel).split(sep).join("/");
  }
}

export interface RetrievalCase {
  query: string;
  /** Doc ids (`architecture/auth`) or doc#anchor (`architecture/auth#luong-dang-nhap`). */
  expected: string[];
  files?: string[];
}

export interface EvalReport {
  k: number;
  cases: { query: string; hit_rank: number | null; recall: number }[];
  recall_at_k: number;
  mrr: number;
}

/** §11: recall@k and MRR over `.smart/evals/retrieval.yaml`. */
export function evaluateRetrieval(ws: SmartWorkspace, cases: RetrievalCase[], k = 5): EvalReport {
  const out: EvalReport["cases"] = [];
  for (const c of cases) {
    const results = ws.search(c.query, { k, activeFiles: c.files });
    const keys = results.map((r) => {
      const id = r.doc_id.slice(r.doc_id.indexOf("/") + 1);
      const anchor = /#([^\]]+)\]$/.exec(r.citation)?.[1];
      return { id, full: anchor ? `${id}#${anchor}` : id };
    });
    const matches = (exp: string, key: { id: string; full: string }) => (exp.includes("#") ? key.full === exp : key.id === exp);
    const firstHit = keys.findIndex((key) => c.expected.some((e) => matches(e, key)));
    const found = c.expected.filter((e) => keys.some((key) => matches(e, key))).length;
    out.push({ query: c.query, hit_rank: firstHit < 0 ? null : firstHit + 1, recall: c.expected.length ? found / c.expected.length : 1 });
  }
  const n = out.length || 1;
  return {
    k,
    cases: out,
    recall_at_k: Number((out.reduce((s, c) => s + c.recall, 0) / n).toFixed(4)),
    mrr: Number((out.reduce((s, c) => s + (c.hit_rank ? 1 / c.hit_rank : 0), 0) / n).toFixed(4)),
  };
}

export function loadRetrievalCases(root: string): RetrievalCase[] {
  const p = join(root, ".smart", "evals", "retrieval.yaml");
  if (!existsSync(p)) throw new Error(`không có ${p}`);
  const data = parseYaml(readFileSync(p, "utf8")) as { cases?: RetrievalCase[] } | RetrievalCase[];
  const cases = Array.isArray(data) ? data : (data?.cases ?? []);
  return cases.map((c) => ({ ...c, expected: Array.isArray(c.expected) ? c.expected : [String(c.expected)] }));
}
