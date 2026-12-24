/**
 * §4.7 design docs: classification by `design_docs.types`, Mermaid sequence messages mapped
 * to source lines (the `element` anchor), threads in `.smart/threads/`, and the prompt used
 * when the user asks an agent about a selection.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import picomatch from "picomatch";
import type { DesignDocType } from "@smart-ide/schemas";
import { parseFrontmatter } from "./frontmatter.js";
import type { DocAnchor } from "./proposals.js";

export const DEFAULT_DOC_TYPES: Record<string, DesignDocType> = {
  "system-design": { match: "docs/design/**/*.md" },
  idp: { match: ["docs/idp/**/*.md", "docs/idp/**/*.openapi.yaml", "docs/idp/**/*.asyncapi.yaml", "docs/idp/**/*.proto"] },
  sequence: { match: ["docs/diagrams/**/*.mmd", "docs/diagrams/**/*.puml"] },
  ui: { match: ["docs/ui/**/*.html", "docs/ui/**/*.png", "docs/ui/**/*.svg"] },
  adr: { match: "docs/adr/**/*.md" },
};

export interface DesignDoc {
  type: string;
  path: string;
  rel: string;
  title: string;
  status?: string;
  owner?: string;
}

const SKIP = new Set(["node_modules", ".git", ".smart", "dist", "out", ".build"]);

/**
 * Regular files under `dir`. Directory symlinks are not followed (loops, trees outside the
 * workspace); a symlink to a file counts as that file; a dangling one is skipped.
 */
export function walkFiles(dir: string, skip: ReadonlySet<string>, onFile: (path: string) => void) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // unreadable directory
  }
  for (const e of entries) {
    if (skip.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, skip, onFile);
    else if (e.isFile()) onFile(p);
    else if (e.isSymbolicLink()) {
      try {
        if (statSync(p).isFile()) onFile(p);
      } catch {
        /* dangling */
      }
    }
  }
}

function walk(root: string, dir: string, out: string[]) {
  walkFiles(dir, SKIP, (p) => out.push(relative(root, p).split(sep).join("/")));
}

export function listDesignDocs(root: string, types: Record<string, DesignDocType> = DEFAULT_DOC_TYPES): DesignDoc[] {
  const files: string[] = [];
  walk(root, root, files);
  const matchers = Object.entries(types).map(([type, t]) => [type, picomatch(t.match)] as const);
  const out: DesignDoc[] = [];
  for (const rel of files) {
    const hit = matchers.find(([, m]) => m(rel));
    if (!hit) continue;
    const path = join(root, rel);
    const doc: DesignDoc = { type: hit[0], path, rel, title: rel.split("/").pop()! };
    if (/\.(md|mmd)$/.test(rel)) {
      const text = readFileSync(path, "utf8");
      const fm = parseFrontmatter(text);
      if (typeof fm.data.title === "string") doc.title = fm.data.title;
      else {
        const h = /^#\s+(.+)$/m.exec(fm.body) ?? /^\s*title:\s*(.+)$/m.exec(text);
        if (h) doc.title = h[1]!.trim();
      }
      if (typeof fm.data.status === "string") doc.status = fm.data.status;
      if (typeof fm.data.owner === "string") doc.owner = fm.data.owner;
    }
    out.push(doc);
  }
  return out.sort((a, b) => a.type.localeCompare(b.type) || a.rel.localeCompare(b.rel));
}

export interface SequenceMessage {
  /** 0-based order in the diagram, same as the order Mermaid renders message labels. */
  index: number;
  /** 1-based source line. */
  line: number;
  from: string;
  to: string;
  arrow: string;
  text: string;
}

const ARROW = /^\s*([^\s:>-][^:]*?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\)|<<-->>|<<->>)\s*([+-]?)([^:]+?)\s*:\s*(.*)$/;

/** Messages of a Mermaid sequence diagram, in source order (§4.7 `element` anchors). */
export function sequenceMessages(source: string): SequenceMessage[] {
  const out: SequenceMessage[] = [];
  source.split(/\r?\n/).forEach((l, i) => {
    if (/^\s*(%%|participant|actor|Note|note|loop|alt|else|opt|par|and|end|rect|critical|break|activate|deactivate|autonumber|title|box|create|destroy)\b/.test(l)) return;
    const m = ARROW.exec(l);
    if (m) out.push({ index: out.length, line: i + 1, from: m[1]!.trim(), to: m[4]!.trim(), arrow: m[2]!, text: m[5]!.trim() });
  });
  return out;
}

export function anchorFor(source: string, lineStart: number, lineEnd = lineStart): DocAnchor {
  const lines = source.split(/\r?\n/);
  return { line_start: lineStart, line_end: lineEnd, quote: lines.slice(lineStart - 1, lineEnd).join("\n") };
}

/** Re-find an anchor after the file changed, by its quote (§4.7). Undefined = "mất vị trí". */
export function reanchor(source: string, a: DocAnchor): DocAnchor | undefined {
  if (!a.quote) return a;
  const lines = source.split(/\r?\n/);
  const n = a.quote.split("\n").length;
  let best: number | undefined;
  for (let i = 0; i + n <= lines.length; i++) {
    if (lines.slice(i, i + n).join("\n") === a.quote && (best === undefined || Math.abs(i + 1 - a.line_start) < Math.abs(best - a.line_start))) best = i + 1;
  }
  return best === undefined ? undefined : { ...a, line_start: best, line_end: best + n - 1 };
}

export function askPrompt(rel: string, source: string, anchor: DocAnchor, question: string): string {
  const lang = rel.endsWith(".mmd") ? "mermaid" : rel.endsWith(".md") ? "markdown" : "";
  return [
    `Câu hỏi về tài liệu thiết kế \`${rel}\`, vùng chọn dòng ${anchor.line_start}${anchor.line_end && anchor.line_end !== anchor.line_start ? `–${anchor.line_end}` : ""}:`,
    "```" + lang + "\n" + (anchor.quote ?? "") + "\n```",
    `Toàn văn tài liệu:\n\`\`\`${lang}\n${source}\n\`\`\``,
    `Câu hỏi: ${question}`,
    [
      "Trả lời ngắn gọn, dẫn nguồn [kb:…] nếu dùng tri thức của dự án.",
      "Nếu cần sửa tài liệu, KHÔNG sửa file trực tiếp: gọi tool `propose_doc_edit` của MCP server smart với",
      `path = "${rel}", anchor = { line_start: ${anchor.line_start}, line_end: ${anchor.line_end ?? anchor.line_start} },`,
      "old = đoạn văn bản nguyên văn cần thay (lấy đúng từ file), new = đoạn thay thế, rationale = lý do. Người dùng sẽ duyệt.",
    ].join("\n"),
  ].join("\n\n");
}

export interface ThreadEntry {
  at: string;
  path: string;
  anchor: DocAnchor;
  agent: string;
  question: string;
  answer: string;
  session: string;
  proposals: string[];
}

/** Threads per document: `.smart/threads/<hash of path>.jsonl` (not committed by default, §15.1). */
export class ThreadStore {
  constructor(readonly root: string) {}

  private file(rel: string) {
    return join(this.root, ".smart", "threads", `${createHash("sha1").update(rel).digest("hex").slice(0, 16)}.jsonl`);
  }

  append(e: ThreadEntry) {
    const f = this.file(e.path);
    mkdirSync(join(this.root, ".smart", "threads"), { recursive: true });
    appendFileSync(f, JSON.stringify(e) + "\n");
  }

  list(rel: string): ThreadEntry[] {
    const f = this.file(rel);
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ThreadEntry);
  }
}
