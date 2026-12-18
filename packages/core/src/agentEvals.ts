/**
 * §11 agent evals: `.smart/evals/agents/*.yaml`, short scenarios scored by assertions
 * (and optionally by an LLM judge run on the same CLI). Each case runs headless in its
 * own session, read-only unless it expects file changes; sessions are discarded after.
 *
 *   agent: reviewer
 *   model: haiku              # optional
 *   cases:
 *     - name: ttl-redis
 *       prompt: "Key Redis của phiên đăng nhập có TTL bao lâu?"
 *       expect:
 *         contains: ["15 phút"]
 *         not_contains: ["1 giờ"]
 *         regex: ["\\[kb:conventions/redis#ttl\\]"]
 *         tool_called: ["mcp__smart__search_knowledge"]
 *         citations: true
 *         files_changed: ["src/**"]   # glob; implies a worktree
 *         max_cost_usd: 0.05
 *       judge: "Câu trả lời có nêu 15 phút và gia hạn khi refresh không?"   # optional, PASS/FAIL
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import { z } from "@smart-ide/schemas";
import type { SessionEvent } from "./runtime.js";
import type { SessionManager } from "./session/manager.js";

const Expect = z.strictObject({
  contains: z.array(z.string()).optional(),
  not_contains: z.array(z.string()).optional(),
  regex: z.array(z.string()).optional(),
  tool_called: z.array(z.string()).optional(),
  citations: z.boolean().optional(),
  files_changed: z.array(z.string()).optional(),
  max_cost_usd: z.number().positive().optional(),
});

const EvalCase = z.strictObject({ name: z.string().min(1), prompt: z.string().min(1), expect: Expect.default({}), judge: z.string().optional() });

export const AgentEvalFile = z.strictObject({
  agent: z.string().min(1),
  cli: z.string().optional(),
  model: z.string().optional(),
  cases: z.array(EvalCase).min(1),
});
export type AgentEvalFile = z.infer<typeof AgentEvalFile>;

export interface EvalCheck {
  name: string;
  pass: boolean;
  detail?: string;
}

export interface EvalCaseResult {
  file: string;
  agent: string;
  name: string;
  pass: boolean;
  checks: EvalCheck[];
  costUsd?: number;
  session: string;
  answer: string;
}

export interface AgentEvalReport {
  cases: EvalCaseResult[];
  passed: number;
  total: number;
  costUsd: number;
}

export function loadAgentEvals(root: string): { file: string; spec: AgentEvalFile }[] {
  const dir = join(root, ".smart", "evals", "agents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => {
      const r = AgentEvalFile.safeParse(parseYaml(readFileSync(join(dir, f), "utf8")));
      if (!r.success) throw new Error(`${f}: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      return { file: f, spec: r.data };
    });
}

export function scoreCase(expect: z.infer<typeof Expect>, answer: string, events: SessionEvent[], changed: string[], costUsd: number | undefined): EvalCheck[] {
  const checks: EvalCheck[] = [];
  const lower = answer.toLowerCase();
  for (const c of expect.contains ?? []) checks.push({ name: `contains "${c}"`, pass: lower.includes(c.toLowerCase()) });
  for (const c of expect.not_contains ?? []) checks.push({ name: `not_contains "${c}"`, pass: !lower.includes(c.toLowerCase()) });
  for (const r of expect.regex ?? []) checks.push({ name: `regex /${r}/`, pass: new RegExp(r, "i").test(answer) });
  const tools = events.filter((e): e is Extract<SessionEvent, { type: "tool_call" }> => e.type === "tool_call").map((e) => e.name);
  for (const t of expect.tool_called ?? []) checks.push({ name: `tool_called ${t}`, pass: tools.includes(t), detail: tools.length ? `đã gọi: ${[...new Set(tools)].join(", ")}` : "không gọi tool nào" });
  if (expect.citations) checks.push({ name: "citations", pass: /\[kb:[^\]]+\]/.test(answer) });
  if (expect.files_changed) {
    const m = picomatch(expect.files_changed);
    checks.push({ name: `files_changed ${expect.files_changed.join(", ")}`, pass: changed.some((f) => m(f)), detail: changed.join(", ") || "không đổi file nào" });
  }
  if (expect.max_cost_usd !== undefined) checks.push({ name: `max_cost_usd ${expect.max_cost_usd}`, pass: costUsd === undefined || costUsd <= expect.max_cost_usd, detail: costUsd === undefined ? "CLI không báo chi phí" : `$${costUsd.toFixed(4)}` });
  return checks;
}

export async function runAgentEvals(
  mgr: SessionManager,
  root: string,
  opts: { only?: string; cli?: string; model?: string; onCase?: (r: EvalCaseResult) => void } = {},
): Promise<AgentEvalReport> {
  const report: AgentEvalReport = { cases: [], passed: 0, total: 0, costUsd: 0 };
  for (const { file, spec } of loadAgentEvals(root)) {
    for (const c of spec.cases) {
      if (opts.only && !`${file}:${c.name}`.includes(opts.only)) continue;
      const needsWorktree = !!c.expect.files_changed;
      const s = mgr.create({
        agent: spec.agent,
        prompt: c.prompt,
        title: `eval · ${c.name}`,
        cli: opts.cli ?? spec.cli,
        model: opts.model ?? spec.model,
        mode: "headless",
        isolation: needsWorktree ? "worktree" : "none",
      });
      const events: SessionEvent[] = [];
      let answer = "";
      const done = await mgr.runHeadless(s.id, c.prompt, {
        onEvent: (e) => {
          events.push(e);
          if (e.type === "text_delta") answer += e.text + "\n";
        },
      });
      const changed = needsWorktree ? mgr.changes(s.id).map((f) => f.path) : [];
      const checks: EvalCheck[] = done.state === "failed" ? [{ name: "session", pass: false, detail: "session lỗi" }] : [];
      checks.push(...scoreCase(c.expect, answer, events, changed, done.usage?.costUsd));
      if (c.judge && done.state !== "failed") {
        const j = mgr.create({ agent: spec.agent, title: `eval judge · ${c.name}`, cli: opts.cli ?? spec.cli, model: opts.model ?? spec.model, mode: "headless", isolation: "none" });
        let verdict = "";
        const jp = `Bạn là người chấm. Tiêu chí: ${c.judge}\n\nCâu trả lời cần chấm:\n"""\n${answer.trim()}\n"""\n\nChỉ trả lời một từ: PASS hoặc FAIL.`;
        const jd = await mgr.runHeadless(j.id, jp, { onEvent: (e) => { if (e.type === "text_delta") verdict += e.text; } });
        checks.push({ name: "judge", pass: /\bPASS\b/.test(verdict) && !/\bFAIL\b/.test(verdict), detail: verdict.trim().slice(0, 200) });
        report.costUsd += jd.usage?.costUsd ?? 0;
        mgr.finish(j.id, "discard");
      }
      mgr.finish(s.id, "discard");
      const r: EvalCaseResult = { file, agent: spec.agent, name: c.name, pass: checks.every((k) => k.pass), checks, costUsd: done.usage?.costUsd, session: s.id, answer: answer.trim() };
      report.cases.push(r);
      report.total++;
      if (r.pass) report.passed++;
      report.costUsd += done.usage?.costUsd ?? 0;
      opts.onCase?.(r);
    }
  }
  return report;
}
