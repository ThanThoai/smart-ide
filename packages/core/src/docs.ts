/**
 * §4.7 design docs: classification by `design_docs.types`, sequence messages (Mermaid and
 * PlantUML) mapped to source lines (the `element` anchor), `rect` anchors on images/UI mocks,
 * threads in `.smart/threads/` with "Chốt" (fold the conclusion into the doc or an ADR),
 * templates for new docs, PlantUML rendering, and the related-docs index used by CodeLens.
 */
import { answerInstructions, firstSection, type AnswerCheck, type AnswerFormat } from "./answers.js";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { deflateRawSync } from "node:zlib";
import picomatch from "picomatch";
import type { DesignDocType } from "@smart-ide/schemas";
import { parseFrontmatter } from "./frontmatter.js";
import type { DocAnchor } from "./proposals.js";
import { insideRoot } from "./proposals.js";
import type { Registry } from "./registry.js";
import { fillTemplate, TemplateStore } from "./templates.js";
import { slugify } from "./text.js";

export const DEFAULT_DOC_TYPES: Record<string, DesignDocType> = {
  "system-design": { match: "docs/design/**/*.md" },
  idp: { match: ["docs/idp/**/*.md", "docs/idp/**/*.openapi.yaml", "docs/idp/**/*.asyncapi.yaml", "docs/idp/**/*.proto"] },
  sequence: { match: ["docs/diagrams/**/*.mmd", "docs/diagrams/**/*.puml", "docs/diagrams/**/*.archify.json"] },
  ui: { match: ["docs/ui/**/*.html", "docs/ui/**/*.png", "docs/ui/**/*.svg"] },
  adr: { match: "docs/adr/**/*.md" },
  report: { match: "docs/reports/**/*.md" },
};

export interface DesignDoc {
  type: string;
  path: string;
  rel: string;
  title: string;
  status?: string;
  owner?: string;
  /** Code globs from the doc's `related` frontmatter (used by CodeLens on code files). */
  related?: string[];
}

const SKIP = new Set(["node_modules", ".git", ".smart", "dist", "out", ".build"]);

function walk(root: string, dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(root, p, out);
    else out.push(relative(root, p).split(sep).join("/"));
  }
}

const asList = (v: unknown): string[] | undefined => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);

/** Type of a workspace-relative path under `types`, or undefined when it is not a design doc. */
export function docTypeOf(rel: string, types: Record<string, DesignDocType> = DEFAULT_DOC_TYPES): string | undefined {
  return Object.entries(types).find(([, t]) => picomatch(t.match)(rel))?.[0];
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
    if (/\.(md|mmd|puml)$/.test(rel)) {
      const text = readFileSync(path, "utf8");
      const fm = parseFrontmatter(text);
      if (typeof fm.data.title === "string") doc.title = fm.data.title;
      else {
        const h = /^#\s+(.+)$/m.exec(fm.body) ?? /^\s*title:?\s+(.+)$/m.exec(text);
        if (h) doc.title = h[1]!.trim();
      }
      if (typeof fm.data.status === "string") doc.status = fm.data.status;
      if (typeof fm.data.owner === "string") doc.owner = fm.data.owner;
      const related = asList(fm.data.related);
      if (related?.length) doc.related = related;
    }
    if (rel.endsWith(".archify.json")) {
      try {
        const j = JSON.parse(readFileSync(path, "utf8")) as { meta?: { title?: unknown } };
        if (typeof j.meta?.title === "string") doc.title = j.meta.title;
      } catch {
        /* invalid JSON: listed with its file name; the viewer shows the error */
      }
    }
    out.push(doc);
  }
  return out.sort((a, b) => a.type.localeCompare(b.type) || a.rel.localeCompare(b.rel));
}

// ---------------------------------------------------------------- sequence messages

export interface SequenceMessage {
  /** 0-based order in the diagram, same as the order the renderer draws message labels. */
  index: number;
  /** 1-based source line. */
  line: number;
  from: string;
  to: string;
  arrow: string;
  text: string;
}

const ARROW = /^\s*([^\s:>-][^:]*?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\)|<<-->>|<<->>)\s*([+-]?)([^:]+?)\s*:\s*(.*)$/;
const MERMAID_SKIP = /^\s*(%%|participant|actor|Note|note|loop|alt|else|opt|par|and|end|rect|critical|break|activate|deactivate|autonumber|title|box|create|destroy)\b/;

/** Messages of a Mermaid sequence diagram, in source order (§4.7 `element` anchors). */
export function sequenceMessages(source: string): SequenceMessage[] {
  const out: SequenceMessage[] = [];
  source.split(/\r?\n/).forEach((l, i) => {
    if (MERMAID_SKIP.test(l)) return;
    const m = ARROW.exec(l);
    if (m) out.push({ index: out.length, line: i + 1, from: m[1]!.trim(), to: m[4]!.trim(), arrow: m[2]!, text: m[5]!.trim() });
  });
  return out;
}

const PUML_ARROW = /^\s*("[^"]+"|[\w.$]+|\[)\s*(<<?-{1,2}(?:\[[^\]]*\])?-?|-{1,2}(?:\[[^\]]*\])?-?>>?|-{1,2}[x\\/]|\.{1,2}>|<\.{1,2})\s*("[^"]+"|[\w.$]+|\])\s*:\s*(.*)$/;
const PUML_SKIP = /^\s*(@|'|participant|actor|boundary|control|entity|database|collections|queue|note|end|alt|else|opt|loop|par|group|break|critical|ref|activate|deactivate|autonumber|title|skinparam|hide|show|box|==|\.\.\.|\|\|\|)/i;

/** Messages of a PlantUML sequence diagram (`A -> B : text`), in source order. */
export function plantUmlMessages(source: string): SequenceMessage[] {
  const out: SequenceMessage[] = [];
  const unq = (s: string) => s.replace(/^"|"$/g, "");
  source.split(/\r?\n/).forEach((l, i) => {
    if (PUML_SKIP.test(l)) return;
    const m = PUML_ARROW.exec(l);
    if (m) out.push({ index: out.length, line: i + 1, from: unq(m[1]!), to: unq(m[3]!), arrow: m[2]!.replace(/\[[^\]]*\]/, ""), text: m[4]!.trim() });
  });
  return out;
}

/** Messages of an Archify sequence IR (`*.archify.json`), with the line of each message object. */
export function archifyMessages(source: string): SequenceMessage[] {
  let doc: { diagram_type?: string; messages?: { id?: string; from: string; to: string; label: string; variant?: string }[] };
  try {
    doc = JSON.parse(source);
  } catch {
    return [];
  }
  if (doc.diagram_type !== "sequence" || !Array.isArray(doc.messages)) return [];
  const lines = source.split(/\r?\n/);
  let from = 0;
  return doc.messages.map((m, index) => {
    const needle = m.id ? `"${m.id}"` : JSON.stringify(m.label);
    let line = lines.findIndex((l, i) => i >= from && l.includes(needle));
    if (line < 0) line = from;
    from = line + 1;
    return { index, line: line + 1, from: m.from, to: m.to, arrow: m.variant === "return" ? "-->>" : "->>", text: m.label };
  });
}

/** Sequence messages of a diagram file, by extension (`.mmd` Mermaid, `.puml` PlantUML, `.archify.json`). */
export function diagramMessages(rel: string, source: string): SequenceMessage[] {
  if (rel.endsWith(".archify.json")) return archifyMessages(source);
  if (/\.(puml|plantuml|pu)$/.test(rel)) return plantUmlMessages(source);
  if (/\.(mmd|mermaid)$/.test(rel)) return sequenceMessages(source);
  return [];
}

// ---------------------------------------------------------------- PlantUML rendering

const PUML_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_";

/** PlantUML server text encoding: raw deflate + PlantUML's base64 alphabet. */
export function encodePlantUml(source: string): string {
  const data = deflateRawSync(Buffer.from(source, "utf8"), { level: 9 });
  let out = "";
  for (let i = 0; i < data.length; i += 3) {
    const b1 = data[i]!;
    const b2 = data[i + 1] ?? 0;
    const b3 = data[i + 2] ?? 0;
    out += PUML_ALPHABET[b1 >> 2]! + PUML_ALPHABET[((b1 & 3) << 4) | (b2 >> 4)]! + PUML_ALPHABET[((b2 & 15) << 2) | (b3 >> 6)]! + PUML_ALPHABET[b3 & 63]!;
  }
  return out;
}

export interface PlantUmlOptions {
  /** Local renderer command, e.g. `plantuml` or `java -jar plantuml.jar`. Default: `$SMART_PLANTUML` or `plantuml`. */
  command?: string;
  /** Opt-in PlantUML server (diagram text leaves the machine). Used only when no local renderer works. */
  server?: string;
  fetcher?: (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

function runPipe(command: string, input: string): Promise<string> {
  const [exe, ...args] = command.split(/\s+/).filter(Boolean);
  return new Promise((resolve, reject) => {
    const child = execFile(exe!, [...args, "-tsvg", "-pipe", "-charset", "UTF-8"], { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(stderr.trim() || err.message), { code: (err as NodeJS.ErrnoException).code }));
      else resolve(stdout);
    });
    child.stdin?.end(input);
  });
}

/** Render PlantUML to SVG: local renderer first, then the configured server (opt-in, §12). */
export async function renderPlantUml(source: string, opts: PlantUmlOptions = {}): Promise<string> {
  const command = opts.command ?? process.env.SMART_PLANTUML ?? "plantuml";
  try {
    return await runPipe(command, source);
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    if (!opts.server) {
      throw new Error(missing
        ? `Không tìm thấy PlantUML ("${command}"). Cài plantuml (vd. brew install plantuml), đặt SMART_PLANTUML, hoặc cấu hình design_docs.plantuml.server.`
        : `PlantUML lỗi: ${(e as Error).message}`);
    }
    if (!missing) throw new Error(`PlantUML lỗi: ${(e as Error).message}`);
  }
  const fetcher = opts.fetcher ?? (globalThis.fetch as unknown as NonNullable<PlantUmlOptions["fetcher"]>);
  const res = await fetcher(`${opts.server!.replace(/\/+$/, "")}/svg/${encodePlantUml(source)}`);
  if (!res.ok) throw new Error(`PlantUML server trả về ${res.status}.`);
  return res.text();
}

// ---------------------------------------------------------------- anchors and prompts

export function anchorFor(source: string, lineStart: number, lineEnd = lineStart): DocAnchor {
  const lines = source.split(/\r?\n/);
  return { line_start: lineStart, line_end: lineEnd, quote: lines.slice(lineStart - 1, lineEnd).join("\n") };
}

/** Re-find an anchor after the file changed, by its quote (§4.7). Undefined = "mất vị trí". */
export function reanchor(source: string, a: DocAnchor): DocAnchor | undefined {
  if (!a.quote || a.rect) return a;
  const lines = source.split(/\r?\n/);
  const n = a.quote.split("\n").length;
  let best: number | undefined;
  for (let i = 0; i + n <= lines.length; i++) {
    if (lines.slice(i, i + n).join("\n") === a.quote && (best === undefined || Math.abs(i + 1 - a.line_start) < Math.abs(best - a.line_start))) best = i + 1;
  }
  return best === undefined ? undefined : { ...a, line_start: best, line_end: best + n - 1 };
}

export const isBinaryDoc = (rel: string) => /\.(png|jpe?g|gif|webp|bmp)$/i.test(rel);

function langOf(rel: string): string {
  if (/\.mmd$/.test(rel)) return "mermaid";
  if (/\.(puml|plantuml)$/.test(rel)) return "plantuml";
  if (/\.md$/.test(rel)) return "markdown";
  if (/\.ya?ml$/.test(rel)) return "yaml";
  if (/\.html?$/.test(rel)) return "html";
  if (/\.svg$/.test(rel)) return "xml";
  if (/\.proto$/.test(rel)) return "protobuf";
  return "";
}

const pct = (n: number) => `${Math.round(n * 1000) / 10}%`;

export function askPrompt(rel: string, source: string, anchor: DocAnchor, question: string, format?: AnswerFormat): string {
  const lang = langOf(rel);
  const parts: string[] = [];
  if (anchor.rect) {
    const r = anchor.rect;
    parts.push(`Câu hỏi về vùng chọn trên ${isBinaryDoc(rel) || rel.endsWith(".svg") ? "hình" : "giao diện"} \`${rel}\`: x=${pct(r.x)}, y=${pct(r.y)}, rộng ${pct(r.w)}, cao ${pct(r.h)} (tính theo kích thước hiển thị).`);
    if (anchor.image) parts.push(`Ảnh cắt của vùng chọn: \`${anchor.image}\` (đường dẫn trong workspace; hãy mở ảnh này để xem).`);
    if (anchor.quote) parts.push("Phần tử nằm trong vùng chọn:\n```" + lang + "\n" + anchor.quote + "\n```");
  } else {
    parts.push(`Câu hỏi về tài liệu thiết kế \`${rel}\`, vùng chọn dòng ${anchor.line_start}${anchor.line_end && anchor.line_end !== anchor.line_start ? `–${anchor.line_end}` : ""}:`);
    parts.push("```" + lang + "\n" + (anchor.quote ?? "") + "\n```");
  }
  if (!isBinaryDoc(rel)) {
    const max = 40_000;
    const text = source.length > max ? source.slice(0, max) + "\n… (đã cắt)" : source;
    parts.push(`Toàn văn tài liệu:\n\`\`\`${lang}\n${text}\n\`\`\``);
  }
  parts.push(`Câu hỏi: ${question}`);
  parts.push([
    "Trả lời ngắn gọn, đi thẳng vào câu hỏi, dẫn nguồn [kb:…] nếu dùng tri thức của dự án.",
    isBinaryDoc(rel)
      ? "Không sửa file ảnh. Nếu cần đổi thiết kế, mô tả thay đổi trong câu trả lời."
      : [
        "Nếu cần sửa tài liệu, KHÔNG sửa file trực tiếp: gọi tool `propose_doc_edit` của MCP server smart với",
        `path = "${rel}", anchor = { line_start: ${anchor.line_start}, line_end: ${anchor.line_end ?? anchor.line_start} },`,
        "old = đoạn văn bản nguyên văn cần thay (lấy đúng từ file), new = đoạn thay thế, rationale = lý do. Người dùng sẽ duyệt.",
      ].join("\n"),
  ].join("\n"));
  if (format) parts.push(answerInstructions(format));
  return parts.join("\n\n");
}

// ---------------------------------------------------------------- threads

export interface ThreadEntry {
  /** Stable id (older entries get one derived from their content). */
  id: string;
  at: string;
  path: string;
  anchor: DocAnchor;
  agent: string;
  question: string;
  answer: string;
  session: string;
  proposals: string[];
  /** Answer format the agent was asked to follow, and whether it did. */
  format?: AnswerCheck;
  /** Set once the user pressed "Chốt". */
  resolved?: ThreadResolution;
}

export interface ThreadResolution {
  at: string;
  to: "doc" | "adr";
  /** Workspace-relative file that received the conclusion. */
  path: string;
  text: string;
}

type ThreadLine = (Omit<ThreadEntry, "id"> & { id?: string; type?: undefined }) | ({ type: "resolve"; id: string } & ThreadResolution);

const threadId = (e: { at: string; question: string; path: string }) => "th-" + createHash("sha1").update(`${e.path}\n${e.at}\n${e.question}`).digest("hex").slice(0, 10);

/** Threads per document: `.smart/threads/<hash of path>.jsonl` (not committed by default, §15.1). */
export class ThreadStore {
  constructor(readonly root: string) {}

  private get dir() {
    return join(this.root, ".smart", "threads");
  }

  private file(rel: string) {
    return join(this.dir, `${createHash("sha1").update(rel).digest("hex").slice(0, 16)}.jsonl`);
  }

  append(e: Omit<ThreadEntry, "id" | "resolved"> & { id?: string }): ThreadEntry {
    const entry = { ...e, id: e.id ?? threadId(e) };
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file(e.path), JSON.stringify(entry) + "\n");
    return entry;
  }

  private read(f: string): ThreadEntry[] {
    if (!existsSync(f)) return [];
    const byId = new Map<string, ThreadEntry>();
    for (const l of readFileSync(f, "utf8").split("\n")) {
      if (!l.trim()) continue;
      const x = JSON.parse(l) as ThreadLine;
      if (x.type === "resolve") {
        const t = byId.get(x.id);
        if (t) t.resolved = { at: x.at, to: x.to, path: x.path, text: x.text };
      } else {
        const id = x.id ?? threadId(x);
        byId.set(id, { ...x, id });
      }
    }
    return [...byId.values()];
  }

  list(rel: string): ThreadEntry[] {
    return this.read(this.file(rel));
  }

  /** Every thread of the workspace. */
  all(): ThreadEntry[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((x) => x.endsWith(".jsonl")).flatMap((f) => this.read(join(this.dir, f)));
  }

  /** Thread counts per document path (for the Docs tree). */
  counts(): Record<string, { open: number; resolved: number }> {
    const out: Record<string, { open: number; resolved: number }> = {};
    if (!existsSync(this.dir)) return out;
    for (const f of readdirSync(this.dir).filter((x) => x.endsWith(".jsonl"))) {
      for (const t of this.read(join(this.dir, f))) {
        const c = (out[t.path] ??= { open: 0, resolved: 0 });
        if (t.resolved) c.resolved++;
        else c.open++;
      }
    }
    return out;
  }

  get(id: string): ThreadEntry {
    if (existsSync(this.dir)) {
      for (const f of readdirSync(this.dir).filter((x) => x.endsWith(".jsonl"))) {
        const t = this.read(join(this.dir, f)).find((x) => x.id === id || x.id.startsWith(id));
        if (t) return t;
      }
    }
    throw new Error(`Không có thread "${id}".`);
  }

  markResolved(t: ThreadEntry, r: ThreadResolution) {
    appendFileSync(this.file(t.path), JSON.stringify({ type: "resolve", id: t.id, ...r }) + "\n");
  }
}

/** A title from a question: its first sentence, cut at a word boundary. */
export function shortTitle(q: string, max = 70): string {
  const first = q.trim().split(/(?<=[.?!])\s/)[0] ?? q;
  if (first.length <= max) return first.replace(/[.?!]$/, "");
  const cut = first.slice(0, max);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), 20)).replace(/[,;:]$/, "") + "…";
}

/** Default conclusion text for "Chốt": the first paragraph of the answer, without citations noise. */
/** Sections that hold the answer itself / its follow-ups, in the built-in answer formats. */
const ANSWER_HEADINGS = ["Trả lời", "Kết luận", "Nhận xét"];
const FOLLOWUP_HEADINGS = ["Đề xuất", "Tương thích", "Vấn đề", "Việc tiếp theo"];

export function conclusionOf(t: ThreadEntry): string {
  const sec = firstSection(t.answer, ANSWER_HEADINGS);
  const para = sec ?? t.answer.trim().split(/\n\s*\n/)[0] ?? "";
  return para.replace(/\s+/g, " ").trim().slice(0, 600);
}

function commentLine(rel: string, text: string): string {
  if (/\.(mmd|mermaid)$/.test(rel)) return `%% ${text}`;
  if (/\.(puml|plantuml)$/.test(rel)) return `' ${text}`;
  if (/\.ya?ml$/.test(rel)) return `# ${text}`;
  if (/\.proto$/.test(rel)) return `// ${text}`;
  if (/\.(html?|svg)$/.test(rel)) return `<!-- ${text.replace(/--/g, "—")} -->`;
  return `> ${text}`;
}

/**
 * "Chốt" (§4.7, §15.1 #6): fold a thread's conclusion into the document (right after the
 * anchor) or into a new ADR, so git keeps the outcome and not the whole Q&A. This is the
 * user's own action, so it writes directly; agents still go through proposals.
 */
export function resolveThread(root: string, id: string, opts: { to: "doc" | "adr"; text?: string; title?: string; types?: Record<string, DesignDocType>; userDir?: string | null }): { thread: ThreadEntry; path: string } {
  const store = new ThreadStore(root);
  const t = store.get(id);
  if (t.resolved) throw new Error(`Thread ${t.id} đã chốt vào ${t.resolved.path}.`);
  const text = (opts.text ?? conclusionOf(t)).trim();
  if (!text) throw new Error("Nội dung chốt trống.");
  const date = new Date().toISOString().slice(0, 10);
  let path: string;
  if (opts.to === "adr") {
    const created = createDoc(root, "adr", opts.title ?? shortTitle(t.question), {
      types: opts.types,
      userDir: opts.userDir,
      vars: {
        context: `Câu hỏi về \`${t.path}\`${t.anchor.rect ? "" : ` (dòng ${t.anchor.line_start})`}: ${t.question}`,
        decision: text,
        consequences: (!opts.text && firstSection(t.answer, FOLLOWUP_HEADINGS)) || "",
        status: "accepted",
      },
    });
    path = created.rel;
  } else {
    if (isBinaryDoc(t.path)) throw new Error("Không ghi được vào file ảnh; hãy chốt vào ADR.");
    const abs = insideRoot(root, t.path);
    const src = readFileSync(abs, "utf8");
    const lines = src.split("\n");
    const a = reanchor(src, t.anchor) ?? t.anchor;
    const at = Math.min(Math.max(a.rect ? lines.length : (a.line_end ?? a.line_start), 0), lines.length);
    const note = commentLine(t.path, `Chốt ${date}: ${text}`);
    lines.splice(at, 0, ...(/\.md$/.test(t.path) ? ["", note, ""] : [note]));
    writeFileSync(abs, lines.join("\n"));
    path = t.path;
  }
  store.markResolved(t, { at: new Date().toISOString(), to: opts.to, path, text });
  return { thread: { ...t, resolved: { at: new Date().toISOString(), to: opts.to, path, text } }, path };
}

/** Prompt that continues a thread in a terminal session ("Mở trong terminal"). */
export function threadPrompt(t: ThreadEntry): string {
  const where = t.anchor.rect ? `vùng chọn trên \`${t.path}\`` : `\`${t.path}\` dòng ${t.anchor.line_start}${t.anchor.line_end && t.anchor.line_end !== t.anchor.line_start ? `–${t.anchor.line_end}` : ""}`;
  return [
    `Tiếp tục thảo luận về ${where}.`,
    t.anchor.quote ? "Vùng chọn:\n```\n" + t.anchor.quote + "\n```" : "",
    t.anchor.image ? `Ảnh cắt: \`${t.anchor.image}\`` : "",
    `Câu hỏi trước: ${t.question}`,
    `Câu trả lời trước (${t.agent}):\n${t.answer}`,
    "Đọc tài liệu đầy đủ trong workspace nếu cần. Sửa tài liệu thiết kế thì dùng `propose_doc_edit` để người dùng duyệt.",
  ].filter(Boolean).join("\n\n");
}

// ---------------------------------------------------------------- new docs and reports from templates

/** Static directory of a type's first glob (`docs/design/**\/*.md` → `docs/design`). */
function typeDir(t: DesignDocType): string {
  const first = asList(t.match)![0]!;
  const base = (picomatch.scan(first) as { base: string }).base;
  return base.replace(/\/+$/, "") || "docs";
}

export interface CreateOptions {
  types?: Record<string, DesignDocType>;
  vars?: Record<string, string>;
  /** User scope dir for templates (`~/.smart`); `null` disables it. */
  userDir?: string | null;
  owner?: string;
}

function templateFor(root: string, id: string, t: DesignDocType | undefined, userDir: string | null | undefined): { ext: string; body: string } {
  if (t?.template) {
    const abs = insideRoot(root, t.template);
    const name = abs.split(sep).pop()!;
    return { ext: name.slice(name.indexOf(".") + 1), body: readFileSync(abs, "utf8") };
  }
  const hit = new TemplateStore(root, userDir).get(id);
  if (!hit) throw new Error(`Chưa có template "${id}"; tạo trong Quản lý template hoặc ~/.smart/templates/${id}.<đuôi>.`);
  return { ext: hit.info.ext, body: hit.body };
}

function writeNew(root: string, rel: string, body: string): { rel: string; path: string } {
  const abs = insideRoot(root, rel);
  if (existsSync(abs)) throw new Error(`Đã có ${rel}.`);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, body);
  return { rel, path: abs };
}

/** Create a doc of `type` from its template; ADRs get the next number. Fails if the file exists. */
export function createDoc(root: string, type: string, title: string, opts: CreateOptions = {}): { rel: string; path: string } {
  const types = opts.types ?? DEFAULT_DOC_TYPES;
  const t = types[type];
  if (!t) throw new Error(`Không có loại tài liệu "${type}" (có: ${Object.keys(types).join(", ")}).`);
  if (!title.trim()) throw new Error("Thiếu tiêu đề.");
  const tpl = templateFor(root, `docs/${type}`, t, opts.userDir);
  const dir = typeDir(t);
  const slug = slugify(title) || "tai-lieu";
  const vars: Record<string, string> = { title: title.trim(), date: new Date().toISOString().slice(0, 10), owner: opts.owner ?? "", status: "draft", slug, ...opts.vars };
  let name = `${slug}.${tpl.ext}`;
  if (type === "adr") {
    const absDir = join(root, dir);
    const nums = existsSync(absDir) ? readdirSync(absDir).map((f) => Number(/^(\d+)-/.exec(f)?.[1] ?? 0)) : [];
    const n = Math.max(0, ...nums) + 1;
    vars.number ??= String(n);
    name = `${String(n).padStart(4, "0")}-${slug}.${tpl.ext}`;
  }
  return writeNew(root, `${dir}/${name}`, fillTemplate(tpl.body, vars));
}

/** Create a report from `reports/<template>` in the report type's folder (`docs/reports/`). */
export function createReport(root: string, template: string, title: string, opts: CreateOptions = {}): { rel: string; path: string } {
  if (!title.trim()) throw new Error("Thiếu tiêu đề.");
  const types = opts.types ?? DEFAULT_DOC_TYPES;
  const tpl = templateFor(root, `reports/${template}`, undefined, opts.userDir);
  const date = new Date().toISOString().slice(0, 10);
  const vars: Record<string, string> = { title: title.trim(), date, owner: opts.owner ?? "", slug: slugify(title), ...opts.vars };
  const dir = types.report ? typeDir(types.report) : "docs/reports";
  return writeNew(root, `${dir}/${date}-${slugify(title) || template}.${tpl.ext}`, fillTemplate(tpl.body, vars));
}

// ---------------------------------------------------------------- related docs (CodeLens)

export interface RelatedEntry {
  kind: "knowledge" | "doc";
  id: string;
  title: string;
  /** Absolute path, to open it. */
  path: string;
  /** Workspace-relative globs of code the entry applies to. */
  globs: string[];
}

/** Knowledge with `applies_to` and design docs with `related`, for CodeLens/hover on code files. */
export function relatedIndex(root: string, registry: Registry, types?: Record<string, DesignDocType>): RelatedEntry[] {
  const out: RelatedEntry[] = [];
  for (const r of registry.list("knowledge")) {
    const globs = asList(r.frontmatter.applies_to);
    if (globs?.length) out.push({ kind: "knowledge", id: r.fullId, title: r.title, path: r.path, globs });
  }
  for (const d of listDesignDocs(root, types)) {
    if (d.related?.length) out.push({ kind: "doc", id: d.rel, title: d.title, path: d.path, globs: d.related });
  }
  return out;
}

/** Entries whose globs match a workspace-relative file. */
export function relatedFor(index: RelatedEntry[], rel: string): RelatedEntry[] {
  return index.filter((e) => picomatch(e.globs, { dot: true })(rel));
}
