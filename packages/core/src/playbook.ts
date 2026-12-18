import { parse as parseYaml } from "yaml";
import { PlaybookStepConfig } from "@smart-ide/schemas";
import type { Diagnostic } from "./types.js";

export interface PlaybookStep {
  id: string;
  config: PlaybookStepConfig;
  prompt: string;
  line: number;
}
export interface ParsedPlaybookBody {
  /** Text before the first step: shared context injected into every step (§4.4). */
  context: string;
  steps: PlaybookStep[];
  diagnostics: Diagnostic[];
}

/**
 * Parse a playbook body in the §4.4 format: each `## <step-id>` heading is a
 * step; the first ```yaml block right under it holds the step fields; the rest
 * of the section is the step prompt.
 */
export function parsePlaybookBody(body: string, path: string, bodyStartLine = 1): ParsedPlaybookBody {
  const lines = body.split(/\r?\n/);
  const diagnostics: Diagnostic[] = [];
  const sections: { id: string; line: number; lines: string[] }[] = [];
  const context: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    const h = !inFence && /^##\s+(.+?)\s*#*\s*$/.exec(l);
    if (h) {
      sections.push({ id: h[1]!.trim(), line: bodyStartLine + i, lines: [] });
    } else if (sections.length) {
      sections[sections.length - 1]!.lines.push(l);
    } else {
      context.push(l);
    }
  }

  const steps: PlaybookStep[] = [];
  const seen = new Set<string>();
  for (const s of sections) {
    const diag = (message: string, severity: Diagnostic["severity"] = "error") =>
      diagnostics.push({ path, line: s.line, severity, message: `bước "${s.id}": ${message}` });
    if (seen.has(s.id)) diag("trùng id với bước trước");
    seen.add(s.id);
    let i = 0;
    while (i < s.lines.length && s.lines[i]!.trim() === "") i++;
    const open = s.lines[i] ?? "";
    if (!/^\s*```ya?ml\s*$/.test(open)) {
      diag("thiếu khối ```yaml ngay dưới heading");
      continue;
    }
    const close = s.lines.findIndex((l, j) => j > i && /^\s*```\s*$/.test(l));
    if (close < 0) {
      diag("khối yaml không được đóng");
      continue;
    }
    let raw: unknown;
    try {
      raw = parseYaml(s.lines.slice(i + 1, close).join("\n")) ?? {};
    } catch (e) {
      diag(`YAML lỗi: ${(e as Error).message}`);
      continue;
    }
    const r = PlaybookStepConfig.safeParse(raw);
    if (!r.success) {
      for (const iss of r.error.issues) diag(`${iss.path.join(".") || "(gốc)"}: ${iss.message}`);
      continue;
    }
    steps.push({ id: s.id, config: r.data, prompt: s.lines.slice(close + 1).join("\n").trim(), line: s.line });
  }
  if (!sections.length) diagnostics.push({ path, severity: "error", message: "playbook chưa có bước nào (heading `##`)" });
  return { context: context.join("\n").trim(), steps, diagnostics };
}
