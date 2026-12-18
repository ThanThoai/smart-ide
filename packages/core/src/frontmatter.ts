import { parse as parseYaml } from "yaml";

export interface Parsed {
  data: Record<string, unknown>;
  body: string;
  /** 1-based line number in the file where `body` starts. */
  bodyStartLine: number;
  error?: string;
}

const FENCE = /^---\s*$/;

/** Split a Markdown file into YAML frontmatter and body. */
export function parseFrontmatter(text: string): Parsed {
  const src = text.replace(/^﻿/, "");
  const lines = src.split(/\r?\n/);
  if (!FENCE.test(lines[0] ?? "")) return { data: {}, body: src, bodyStartLine: 1 };
  const end = lines.findIndex((l, i) => i > 0 && FENCE.test(l));
  if (end < 0) return { data: {}, body: src, bodyStartLine: 1, error: "frontmatter không có dòng `---` kết thúc" };
  const body = lines.slice(end + 1).join("\n");
  try {
    const data = parseYaml(lines.slice(1, end).join("\n")) ?? {};
    if (typeof data !== "object" || Array.isArray(data)) {
      return { data: {}, body, bodyStartLine: end + 2, error: "frontmatter phải là một object YAML" };
    }
    return { data: data as Record<string, unknown>, body, bodyStartLine: end + 2 };
  } catch (e) {
    return { data: {}, body, bodyStartLine: end + 2, error: `YAML lỗi: ${(e as Error).message}` };
  }
}
