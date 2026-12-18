import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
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

// ---------------------------------------------------------------- builder model (workflow editor)

/** Editable form of a playbook, used by the visual builder ("Quy trình"). */
export interface PlaybookModel {
  id: string;
  description: string;
  inputs: Record<string, { type?: string; required?: boolean; description?: string }>;
  /** Shared context injected into every step. */
  context: string;
  steps: { id: string; config: PlaybookStepConfig; prompt: string }[];
}

const STEP_ID = /^[a-z0-9][\w-]*$/i;

/** Problems that would stop the model from being saved or run. */
export function validatePlaybookModel(m: PlaybookModel, agents?: string[], formats?: string[]): string[] {
  const errs: string[] = [];
  if (!/^[a-z0-9][\w-]*$/i.test(m.id ?? "")) errs.push("Id quy trình chỉ gồm chữ, số, - và _.");
  if (!m.description?.trim()) errs.push("Thiếu mô tả.");
  if (!m.steps?.length) errs.push("Cần ít nhất một bước.");
  const seen = new Set<string>();
  m.steps?.forEach((s, i) => {
    const at = `Bước ${i + 1}${s.id ? ` "${s.id}"` : ""}`;
    if (!STEP_ID.test(s.id ?? "")) errs.push(`${at}: id chỉ gồm chữ, số, - và _.`);
    if (seen.has(s.id)) errs.push(`${at}: trùng id.`);
    seen.add(s.id);
    const r = PlaybookStepConfig.safeParse(s.config);
    if (!r.success) for (const iss of r.error.issues) errs.push(`${at}: ${iss.path.join(".") || "cấu hình"}: ${iss.message}`);
    else {
      if (agents && !agents.includes(r.data.agent)) errs.push(`${at}: không có agent "${r.data.agent}".`);
      const f = r.data.format?.replace(/^answers\//, "");
      if (f && formats && !formats.includes(f)) errs.push(`${at}: không có mẫu trả lời "answers/${f}".`);
    }
    for (const ref of `${s.prompt} ${s.config?.when ?? ""}`.matchAll(/\{\{\s*steps\.([\w-]+)\./g)) {
      const j = m.steps.findIndex((x) => x.id === ref[1]);
      if (j < 0) errs.push(`${at}: tham chiếu bước không tồn tại "${ref[1]}".`);
      else if (j >= i) errs.push(`${at}: tham chiếu "${ref[1]}" phải là bước đứng trước.`);
    }
    for (const ref of `${s.prompt} ${s.config?.when ?? ""}`.matchAll(/\{\{\s*inputs\.([\w-]+)/g)) {
      if (!m.inputs?.[ref[1]!]) errs.push(`${at}: chưa khai báo input "${ref[1]}".`);
    }
  });
  return errs;
}

/** Render a model to the §4.4 Markdown format (frontmatter + `## step` sections). */
export function serializePlaybook(m: PlaybookModel): string {
  const fm: Record<string, unknown> = { id: m.id, description: m.description };
  const inputs = Object.entries(m.inputs ?? {});
  if (inputs.length) fm.inputs = Object.fromEntries(inputs.map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined && x !== ""))]));
  const out = ["---", stringifyYaml(fm).trimEnd(), "---"];
  if (m.context?.trim()) out.push(m.context.trim(), "");
  for (const s of m.steps) {
    const cfg = Object.fromEntries(Object.entries(s.config).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)));
    out.push(`## ${s.id}`, "```yaml", stringifyYaml(cfg, { flow: false }).trimEnd(), "```");
    if (s.prompt?.trim()) out.push(s.prompt.trim());
    out.push("");
  }
  return out.join("\n");
}

/** Parse a playbook file into the builder model (diagnostics are returned, not thrown). */
export function readPlaybookModel(text: string, path = "playbook.md"): { model: PlaybookModel; diagnostics: Diagnostic[] } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const fm = (m ? (parseYaml(m[1]!) as Record<string, unknown>) : {}) ?? {};
  const body = m ? text.slice(m[0].length) : text;
  const bodyStart = m ? m[0].split("\n").length : 1;
  const parsed = parsePlaybookBody(body, path, bodyStart);
  return {
    model: {
      id: String(fm.id ?? ""),
      description: String(fm.description ?? ""),
      inputs: (fm.inputs as PlaybookModel["inputs"]) ?? {},
      context: parsed.context,
      steps: parsed.steps.map((s) => ({ id: s.id, config: s.config, prompt: s.prompt })),
    },
    diagnostics: parsed.diagnostics,
  };
}
