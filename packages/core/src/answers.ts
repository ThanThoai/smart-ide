/**
 * Answer formats: templates (`answers/<name>`) that fix the shape of an agent's answer when smartd
 * builds the prompt and keeps the answer (doc questions and threads, playbook steps). They live in
 * the same stores as doc/report templates (workspace `.smart/templates/answers/` > user
 * `~/.smart/templates/answers/` > built-in), so a team or a person can change them.
 *
 * File format (Markdown):
 *
 *   ---
 *   description: Hỏi về tài liệu
 *   max_words: 180
 *   ---
 *   ## Trả lời
 *   1–3 câu trả lời thẳng câu hỏi.
 *   ## Đề xuất (nếu có)
 *   …
 *
 * Every `## heading` is a section the agent must keep, in order; a heading ending with
 * "(nếu có)" / "(optional)" may be dropped. The text under a heading is guidance for the agent.
 * Interactive terminal sessions are not constrained: there the user is talking to the agent.
 */
import { parseFrontmatter } from "./frontmatter.js";
import { specKind } from "./idp.js";
import type { DocAnchor } from "./proposals.js";
import type { SessionEvent } from "./runtime.js";
import type { SessionRecord } from "./session/store.js";
import type { SessionManager } from "./session/manager.js";
import { TemplateStore } from "./templates.js";

export interface AnswerSection {
  heading: string;
  required: boolean;
  guide: string;
}

export interface AnswerFormat {
  /** Template id, e.g. `answers/doc`. */
  id: string;
  description?: string;
  maxWords?: number;
  sections: AnswerSection[];
}

export interface AnswerCheck {
  format: string;
  /** Required headings that are missing. */
  missing: string[];
  words: number;
  maxWords?: number;
  /** Words above 1.5 × max_words: too long to keep. */
  tooLong: boolean;
  ok: boolean;
  /** Set when a repair turn rewrote the answer. */
  repaired?: boolean;
}

const OPTIONAL = /\s*\((nếu có|tùy chọn|optional)\)\s*$/i;

const norm = (s: string) => s.normalize("NFC").replace(OPTIONAL, "").replace(/[*_`:#]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

export function parseAnswerFormat(id: string, text: string): AnswerFormat {
  const fm = parseFrontmatter(text);
  const sections: AnswerSection[] = [];
  let cur: AnswerSection | undefined;
  for (const line of fm.body.split("\n")) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      cur = { heading: h[1]!.replace(OPTIONAL, "").trim(), required: !OPTIONAL.test(h[1]!), guide: "" };
      sections.push(cur);
    } else if (cur) cur.guide += line + "\n";
  }
  for (const s of sections) s.guide = s.guide.trim();
  const max = Number(fm.data.max_words);
  if (!sections.length) throw new Error(`Mẫu trả lời ${id} không có tiêu đề "## …" nào.`);
  return { id, description: typeof fm.data.description === "string" ? fm.data.description : undefined, maxWords: Number.isFinite(max) && max > 0 ? max : undefined, sections };
}

/** Effective format for `answers/<name>` (workspace > user > built-in). */
export function loadAnswerFormat(root: string | undefined, name: string, userDir?: string | null): AnswerFormat {
  const id = name.startsWith("answers/") ? name : `answers/${name}`;
  const t = new TemplateStore(root, userDir).get(id);
  if (!t) throw new Error(`Không có mẫu trả lời "${id}" (xem: smart template list --kind answers).`);
  return parseAnswerFormat(id, t.body);
}

/** Built-in format for a doc question, from what the user selected. */
export function answerFormatFor(rel: string, anchor: DocAnchor, source?: string): "ui" | "diagram" | "spec" | "doc" {
  if (anchor.rect) return "ui";
  if (/\.(mmd|mermaid|puml|plantuml)$/i.test(rel) || /\.archify\.json$/i.test(rel)) return "diagram";
  if (specKind(rel, source)) return "spec";
  return "doc";
}

/** Prompt block that asks for the format. */
export function answerInstructions(f: AnswerFormat): string {
  const skeleton = f.sections
    .map((s) => `## ${s.heading}${s.required ? "" : " (bỏ nếu không có)"}\n${s.guide ? `<!-- ${s.guide.replace(/\n+/g, " ")} -->` : ""}`.trim())
    .join("\n");
  return [
    `Định dạng câu trả lời (mẫu ${f.id}): viết Markdown đúng các tiêu đề dưới đây, đúng thứ tự, giữ nguyên chữ của tiêu đề.`,
    "Không thêm lời mở đầu, không nhắc lại câu hỏi, không kết thúc bằng lời chào hay tóm tắt lại.",
    f.maxWords ? `Tổng cộng tối đa khoảng ${f.maxWords} từ; ưu tiên gạch đầu dòng ngắn.` : "Ưu tiên gạch đầu dòng ngắn.",
    "Mục bắt buộc mà không có gì để nói thì ghi “Không có.”. Dòng <!-- --> là hướng dẫn, không chép vào câu trả lời.",
    "```markdown\n" + skeleton + "\n```",
  ].join("\n");
}

export function countWords(text: string): number {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/^#+\s.*$/gm, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Headings (`#`–`####`, or a bold-only line) found in an answer, normalised. */
function headingsOf(text: string): string[] {
  const out: string[] = [];
  for (const line of text.replace(/```[\s\S]*?```/g, "").split("\n")) {
    const h = /^\s{0,3}#{1,4}\s+(.+?)\s*#*\s*$/.exec(line) ?? /^\s*\*\*(.+?)\*\*\s*:?\s*$/.exec(line);
    if (h) out.push(norm(h[1]!));
  }
  return out;
}

export function checkAnswer(text: string, f: AnswerFormat): AnswerCheck {
  const found = headingsOf(text);
  const missing = f.sections.filter((s) => s.required && !found.includes(norm(s.heading))).map((s) => s.heading);
  const words = countWords(text);
  const tooLong = f.maxWords !== undefined && words > f.maxWords * 1.5;
  return { format: f.id, missing, words, maxWords: f.maxWords, tooLong, ok: !missing.length && !tooLong };
}

/** Follow-up turn asking the agent to rewrite an answer that broke the format. */
export function repairPrompt(f: AnswerFormat, c: AnswerCheck): string {
  const why = [
    c.missing.length ? `thiếu mục: ${c.missing.map((h) => `“## ${h}”`).join(", ")}` : "",
    c.tooLong ? `dài ${c.words} từ (giới hạn ~${f.maxWords})` : "",
  ].filter(Boolean).join("; ");
  return `Câu trả lời vừa rồi chưa đúng định dạng (${why}). Viết lại toàn bộ câu trả lời, giữ nội dung chính, không gọi thêm tool, không giải thích việc viết lại.\n\n${answerInstructions(f)}`;
}

/** Body of one section (by heading, case/diacritic-insensitive on the heading text), or undefined. */
export function sectionOf(text: string, heading: string): string | undefined {
  const want = norm(heading);
  const lines = text.split("\n");
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const h = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/.exec(lines[i]!);
    if (!h) continue;
    if (start >= 0 && h[1]!.length <= level) return lines.slice(start, i).join("\n").trim() || undefined;
    if (start < 0 && norm(h[2]!) === want) {
      start = i + 1;
      level = h[1]!.length;
    }
  }
  return start >= 0 ? lines.slice(start).join("\n").trim() || undefined : undefined;
}

const EMPTY = /^(không có|không|none|n\/a)\.?$/i;

/** First non-empty section among `headings` (used by "Chốt" and ADRs). */
export function firstSection(text: string, headings: string[]): string | undefined {
  for (const h of headings) {
    const s = sectionOf(text, h);
    if (s && !EMPTY.test(s.trim())) return s;
  }
  return undefined;
}

/**
 * Keep only the formatted answer: agents often narrate tool use first ("Tôi sẽ đọc file…").
 * Starts at the last text message that opens one of the format's headings.
 */
export function trimToFormat(messages: string[], f: AnswerFormat): string {
  const heads = new Set(f.sections.map((s) => norm(s.heading)));
  const opening = norm(f.sections[0]!.heading);
  const has = (m: string, pred: (h: string) => boolean) => headingsOf(m).some(pred);
  let i = messages.findLastIndex((m) => has(m, (h) => h === opening));
  if (i < 0) i = messages.findLastIndex((m) => has(m, (h) => heads.has(h)));
  if (i < 0) return messages.join("\n").trim();
  const lines = messages.slice(i).join("\n").split("\n");
  const at = lines.findIndex((l) => {
    const h = /^\s{0,3}#{1,4}\s+(.+?)\s*#*\s*$/.exec(l) ?? /^\s*\*\*(.+?)\*\*\s*:?\s*$/.exec(l);
    return !!h && heads.has(norm(h[1]!));
  });
  return lines.slice(Math.max(at, 0)).join("\n").trim();
}

export interface FormattedRun {
  done: SessionRecord;
  answer: string;
  /** Every text message of every turn (for ```json outputs and logs). */
  raw: string;
  check?: AnswerCheck;
}

/**
 * One headless turn whose answer must follow `format`; if it does not (missing required
 * headings or far too long), one repair turn in the same session rewrites it.
 */
export async function runFormatted(
  mgr: SessionManager,
  sessionId: string,
  prompt: string,
  format: AnswerFormat | undefined,
  opts: { repair?: boolean; onEvent?: (e: SessionEvent) => void } = {},
): Promise<FormattedRun> {
  const turn = async (p: string) => {
    const messages: string[] = [];
    const done = await mgr.runHeadless(sessionId, p, {
      onEvent: (e) => {
        if (e.type === "text_delta") messages.push(e.text);
        opts.onEvent?.(e);
      },
    });
    return { done, messages };
  };
  let { done, messages } = await turn(prompt);
  const all = [...messages];
  const raw = () => all.join("\n").trim();
  if (!format || done.state === "failed") return { done, answer: messages.join("\n").trim(), raw: raw() };
  let answer = trimToFormat(messages, format);
  let check = checkAnswer(answer, format);
  if (!check.ok && opts.repair !== false) {
    const r = await turn(repairPrompt(format, check));
    all.push(...r.messages);
    if (r.done.state !== "failed" && r.messages.length) {
      const fixed = trimToFormat(r.messages, format);
      const c2 = checkAnswer(fixed, format);
      // Keep the rewrite unless it is worse.
      if (c2.missing.length <= check.missing.length) {
        answer = fixed;
        check = { ...c2, repaired: true };
      }
    }
    done = r.done;
  }
  return { done, answer, raw: raw(), check };
}
