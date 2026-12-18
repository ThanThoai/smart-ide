import { estimateTokens } from "./text.js";

export interface Chunk {
  ordinal: number;
  headingPath: string;
  /** Innermost heading, used for the citation anchor. */
  heading: string | null;
  text: string;
  tokenCount: number;
  startLine: number;
  endLine: number;
}

export interface ChunkOptions {
  maxTokens?: number;
}

interface Section {
  path: string[];
  lines: string[];
  start: number;
}

/**
 * §5: split by Markdown heading; sections larger than `maxTokens` (default 800)
 * are split on paragraph boundaries with a one-sentence overlap.
 */
export function chunkMarkdown(body: string, title: string, bodyStartLine = 1, opts: ChunkOptions = {}): Chunk[] {
  const maxTokens = opts.maxTokens ?? 800;
  const lines = body.split(/\r?\n/);
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  let cur: Section = { path: [], lines: [], start: bodyStartLine };
  let inFence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      sections.push(cur);
      const level = m[1]!.length;
      while (stack.length && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, text: m[2]! });
      cur = { path: stack.map((s) => s.text), lines: [], start: bodyStartLine + i };
    }
    cur.lines.push(line);
  });
  sections.push(cur);

  const chunks: Chunk[] = [];
  for (const s of sections) {
    const content = s.lines.filter((l) => !/^#{1,6}\s/.test(l) || l !== s.lines[0]).join("\n").trim();
    if (!content) continue;
    // A document-level `# Title` equal to the doc title adds no information to the path.
    const path = s.path[0] === title ? s.path.slice(1) : s.path;
    const headingPath = [title, ...path].join(" > ");
    const heading = s.path.length ? s.path[s.path.length - 1]! : null;
    for (const piece of splitSection(s, maxTokens)) {
      chunks.push({
        ordinal: chunks.length,
        headingPath,
        heading,
        text: piece.text,
        tokenCount: estimateTokens(piece.text),
        startLine: piece.start,
        endLine: piece.end,
      });
    }
  }
  return chunks;
}

function splitSection(s: Section, maxTokens: number): { text: string; start: number; end: number }[] {
  const whole = s.lines.join("\n").trim();
  const end = s.start + s.lines.length - 1;
  if (estimateTokens(whole) <= maxTokens) return [{ text: whole, start: s.start, end }];

  // Paragraphs (blank-line separated), keeping fenced code blocks intact.
  const paras: { text: string; start: number; end: number }[] = [];
  let buf: string[] = [];
  let bufStart = s.start;
  let inFence = false;
  const flush = (i: number) => {
    const t = buf.join("\n").trim();
    if (t) paras.push({ text: t, start: bufStart, end: s.start + i - 1 });
    buf = [];
    bufStart = s.start + i + 1;
  };
  s.lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (!inFence && l.trim() === "") flush(i);
    else buf.push(l);
  });
  flush(s.lines.length);

  const out: { text: string; start: number; end: number }[] = [];
  let acc: typeof paras = [];
  const emit = () => {
    if (!acc.length) return;
    out.push({ text: acc.map((p) => p.text).join("\n\n"), start: acc[0]!.start, end: acc[acc.length - 1]!.end });
  };
  for (const p of paras) {
    const size = estimateTokens(acc.map((a) => a.text).join("\n\n") + "\n\n" + p.text);
    if (acc.length && size > maxTokens) {
      emit();
      const prev = acc[acc.length - 1]!;
      const overlap = lastSentence(prev.text);
      acc = overlap ? [{ text: overlap, start: prev.end, end: prev.end }] : [];
    }
    acc.push(p);
  }
  emit();
  return out;
}

function lastSentence(text: string): string {
  const parts = text.split(/(?<=[.!?…])\s+/);
  const last = parts[parts.length - 1]?.trim() ?? "";
  return last.length > 400 ? "" : last;
}
