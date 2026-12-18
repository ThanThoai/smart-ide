/**
 * Proposals: agents never write docs or knowledge directly (G5). They propose; the user
 * accepts (the write is the user's action) or rejects. Stored in `.smart/proposals/<id>.json`.
 *
 * - doc (§4.7, `propose_doc_edit`): replace `old` with `new` near an anchor in a design doc
 * - knowledge (§6.4, `propose_knowledge_edit` / `write_knowledge`): full new content of a
 *   `.smart/knowledge/<id>.md` file; the diff is computed for review
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { KnowledgeFrontmatter } from "@smart-ide/schemas";
import { parseFrontmatter } from "./frontmatter.js";
import { redactSecrets } from "./secrets.js";

export interface DocAnchor {
  /** 1-based lines in the source file. */
  line_start: number;
  line_end?: number;
  quote?: string;
  /** §4.7 `rect` anchor on an image or UI mock: fractions (0–1) of the rendered width/height. */
  rect?: { x: number; y: number; w: number; h: number };
  /** Workspace-relative path of the cropped selection image sent with the question. */
  image?: string;
}

interface ProposalBase {
  id: string;
  state: "open" | "accepted" | "rejected";
  createdAt: string;
  decidedAt?: string;
  session?: string;
  agent?: string;
  rationale?: string;
}

export interface DocProposal extends ProposalBase {
  kind: "doc";
  /** Workspace-relative path. */
  path: string;
  anchor: DocAnchor;
  old: string;
  new: string;
  /** A new document: `new` is its full content and the file must not exist yet. */
  create?: boolean;
}

export interface KnowledgeProposal extends ProposalBase {
  kind: "knowledge";
  /** Knowledge id (path under .smart/knowledge without .md). */
  knowledgeId: string;
  /** Workspace-relative path of the file. */
  path: string;
  before: string | null;
  after: string;
}

export type Proposal = DocProposal | KnowledgeProposal;

/** Resolve a workspace-relative path and refuse anything outside the workspace. */
export function insideRoot(root: string, p: string): string {
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`Đường dẫn ngoài workspace: ${p}`);
  return abs;
}

/** Index of `old` in `text`, choosing the occurrence closest to the anchor line. */
function locate(text: string, old: string, anchor: DocAnchor): number {
  if (!old) return -1;
  const lineStart = (n: number) => {
    let i = 0;
    for (let l = 1; l < n && i >= 0; l++) i = text.indexOf("\n", i) + 1 || -1;
    return Math.max(0, i);
  };
  const target = lineStart(anchor.line_start);
  let best = -1;
  for (let i = text.indexOf(old); i >= 0; i = text.indexOf(old, i + 1)) {
    if (best < 0 || Math.abs(i - target) < Math.abs(best - target)) best = i;
  }
  return best;
}

export function applyDocEdit(text: string, p: Pick<DocProposal, "old" | "new" | "anchor">): string {
  const i = locate(text, p.old, p.anchor);
  if (i < 0) throw new Error("Không tìm thấy đoạn cần sửa trong file (file đã đổi sau khi agent đề xuất?).");
  return text.slice(0, i) + p.new + text.slice(i + p.old.length);
}

/** Minimal unified-style line diff for review output (LCS on lines). */
export function lineDiff(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (i < n && (j >= m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) out.push(`- ${a[i++]}`); // removals before additions
    else out.push(`+ ${b[j++]}`);
  }
  return out.join("\n");
}

export class ProposalStore {
  readonly dir: string;

  constructor(readonly root: string) {
    this.dir = join(root, ".smart", "proposals");
  }

  private save<T extends Proposal>(p: T): T {
    mkdirSync(this.dir, { recursive: true });
    const f = join(this.dir, `${p.id}.json`);
    writeFileSync(f + ".tmp", JSON.stringify(p, null, 2));
    renameSync(f + ".tmp", f);
    return p;
  }

  private newId(kind: string) {
    return `${kind}-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex")}`;
  }

  list(filter: { state?: Proposal["state"]; kind?: Proposal["kind"]; session?: string } = {}): Proposal[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(this.dir, f), "utf8")) as Proposal)
      .filter((p) => (!filter.state || p.state === filter.state) && (!filter.kind || p.kind === filter.kind) && (!filter.session || p.session === filter.session))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(id: string): Proposal {
    const f = join(this.dir, `${id}.json`);
    if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8")) as Proposal;
    const hits = this.list().filter((p) => p.id.startsWith(id));
    if (hits.length === 1) return hits[0]!;
    throw new Error(hits.length ? `"${id}" khớp nhiều đề xuất.` : `Không có đề xuất "${id}".`);
  }

  proposeDocEdit(input: { path: string; anchor: DocAnchor; old: string; new: string; rationale?: string; session?: string; agent?: string }): DocProposal {
    const abs = insideRoot(this.root, input.path);
    if (!existsSync(abs)) throw new Error(`Không có file ${input.path}.`);
    const rel = relative(this.root, abs).split("\\").join("/");
    const text = readFileSync(abs, "utf8");
    // Validate now so the agent gets feedback while it can still fix the proposal.
    applyDocEdit(text, input);
    if (input.old === input.new) throw new Error("Đề xuất không thay đổi gì.");
    return this.save({ kind: "doc", id: this.newId("doc"), state: "open", createdAt: new Date().toISOString(), ...input, path: rel });
  }

  /** Propose a new design doc (e.g. an Archify diagram drawn by an agent); written on accept. */
  proposeDocCreate(input: { path: string; content: string; rationale?: string; session?: string; agent?: string; allowed?: (rel: string) => boolean }): DocProposal {
    const abs = insideRoot(this.root, input.path);
    const rel = relative(this.root, abs).split("\\").join("/");
    if (rel.startsWith(".smart/")) throw new Error("Không tạo tài liệu trong .smart/; tri thức dùng write_knowledge.");
    if (input.allowed && !input.allowed(rel)) throw new Error(`${rel} không khớp loại tài liệu thiết kế nào (design_docs.types).`);
    if (existsSync(abs)) throw new Error(`Đã có ${rel}; dùng propose_doc_edit để sửa.`);
    if (!input.content.trim()) throw new Error("Nội dung trống.");
    if (/\.json$/.test(rel)) {
      try {
        JSON.parse(input.content);
      } catch (e) {
        throw new Error(`JSON lỗi: ${(e as Error).message}`);
      }
    }
    const secrets = redactSecrets(input.content).found;
    if (secrets.length) throw new Error(`Nội dung có chuỗi giống secret (${secrets.join(", ")}); hãy bỏ đi rồi đề xuất lại.`);
    return this.save({ kind: "doc", id: this.newId("doc"), state: "open", createdAt: new Date().toISOString(), path: rel, anchor: { line_start: 1 }, old: "", new: input.content, create: true, rationale: input.rationale, session: input.session, agent: input.agent });
  }

  proposeKnowledge(input: { knowledgeId: string; content: string; rationale?: string; session?: string; agent?: string; mustExist?: boolean }): KnowledgeProposal {
    const id = input.knowledgeId.replace(/\.md$/, "").replace(/^\/+/, "");
    if (!/^[\w.-]+(\/[\w.-]+)*$/.test(id) || id.split("/").some((seg) => seg === "." || seg === "..")) throw new Error(`Id tri thức không hợp lệ: ${input.knowledgeId}`);
    const rel = `.smart/knowledge/${id}.md`;
    const abs = insideRoot(this.root, rel);
    const before = existsSync(abs) ? readFileSync(abs, "utf8") : null;
    if (input.mustExist && before === null) throw new Error(`Chưa có tri thức "${id}"; dùng write_knowledge để tạo mới.`);
    if (!input.mustExist && before !== null) throw new Error(`Đã có tri thức "${id}"; dùng propose_knowledge_edit để sửa.`);
    const fm = parseFrontmatter(input.content);
    if (fm.error) throw new Error(`Frontmatter lỗi: ${fm.error}`);
    const parsed = KnowledgeFrontmatter.safeParse(fm.data);
    if (!parsed.success) throw new Error(`Frontmatter không hợp lệ: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    const secrets = redactSecrets(input.content).found;
    if (secrets.length) throw new Error(`Nội dung có chuỗi giống secret (${secrets.join(", ")}); hãy bỏ đi rồi đề xuất lại.`);
    if (before === input.content) throw new Error("Đề xuất không thay đổi gì.");
    return this.save({
      kind: "knowledge",
      id: this.newId("kb"),
      state: "open",
      createdAt: new Date().toISOString(),
      knowledgeId: id,
      path: rel,
      before,
      after: input.content,
      rationale: input.rationale,
      session: input.session,
      agent: input.agent,
    });
  }

  /** Before/after text of a proposal, for review and diagram renders. */
  preview(id: string): { path: string; before: string; after: string; diff: string } {
    const p = this.get(id);
    if (p.kind === "knowledge") return { path: p.path, before: p.before ?? "", after: p.after, diff: lineDiff(p.before ?? "", p.after) };
    if (p.create) return { path: p.path, before: "", after: p.new, diff: lineDiff("", p.new) };
    const before = readFileSync(insideRoot(this.root, p.path), "utf8");
    const after = applyDocEdit(before, p);
    return { path: p.path, before, after, diff: lineDiff(before, after) };
  }

  /** The user's decision. Accepting writes the file. */
  accept(id: string): Proposal {
    const p = this.get(id);
    if (p.state !== "open") throw new Error(`Đề xuất ${p.id} đã ${p.state === "accepted" ? "được chấp nhận" : "bị bỏ"}.`);
    const abs = insideRoot(this.root, p.path);
    if (p.kind === "doc" && p.create) {
      if (existsSync(abs)) throw new Error(`Đã có ${p.path}; đề xuất tạo mới không còn áp dụng được.`);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, p.new);
    } else if (p.kind === "doc") {
      writeFileSync(abs, applyDocEdit(readFileSync(abs, "utf8"), p));
    } else {
      const cur = existsSync(abs) ? readFileSync(abs, "utf8") : null;
      if (cur !== p.before) throw new Error("Tri thức đã thay đổi sau khi agent đề xuất; hãy yêu cầu đề xuất lại.");
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, p.after);
    }
    return this.save({ ...p, state: "accepted", decidedAt: new Date().toISOString() });
  }

  reject(id: string): Proposal {
    const p = this.get(id);
    if (p.state !== "open") throw new Error(`Đề xuất ${p.id} không còn mở.`);
    return this.save({ ...p, state: "rejected", decidedAt: new Date().toISOString() });
  }
}
