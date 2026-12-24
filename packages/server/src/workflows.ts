/**
 * M4/M5 commands: playbooks (§8), design docs (§4.7), proposals (§4.7, §6.4),
 * external sources (§4.6) and agent evals (§11).
 */
import { readFileSync } from "node:fs";
import {
  anchorFor,
  askPrompt,
  insideRoot,
  isDue,
  listDesignDocs,
  parsePlaybookBody,
  PlaybookRunner,
  ProposalStore,
  readSourceState,
  Registry,
  runAgentEvals,
  sequenceMessages,
  SessionManager,
  SmartWorkspace,
  syncGitSource,
  ThreadStore,
  type PlaybookDef,
  type RunRecord,
  type SessionEvent,
} from "@smart-ide/core";
import type { PlaybookFrontmatter } from "@smart-ide/schemas";
import { SMART_CMD } from "./sessions.js";

export const WORKFLOW_COMMANDS = new Set(["playbook", "docs", "doc", "proposals", "proposal", "sources"]);

export interface WorkflowValues {
  root: string;
  noUser?: boolean;
  json?: boolean;
  agent?: string;
  input?: string[];
  set?: string[];
  note?: string;
  line?: string;
  lineEnd?: string;
  state?: string;
  kind?: string;
  due?: boolean;
  only?: string;
  cli?: string;
  model?: string;
}

function parsePairs(pairs: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of pairs) {
    const i = p.indexOf("=");
    if (i <= 0) throw new Error(`Cần dạng khóa=giá trị: ${p}`);
    const raw = p.slice(i + 1);
    let v: unknown = raw;
    try {
      v = JSON.parse(raw);
    } catch {
      /* plain string */
    }
    out[p.slice(0, i)] = v;
  }
  return out;
}

function context(v: WorkflowValues) {
  const userDir = v.noUser ? null : undefined;
  let ws: SmartWorkspace | undefined;
  const mgr = new SessionManager(v.root, {
    userDir,
    smart: SMART_CMD,
    injector: (prompt, agentId) => {
      ws ??= SmartWorkspace.open(v.root, { userDir });
      return ws.autoInject(prompt, { agentId });
    },
  });
  const registry = new Registry(v.root, { userDir }).load();
  const loadPlaybook = (id: string): PlaybookDef => {
    const r = registry.get("playbook", id);
    if (!r) throw new Error(`Không có playbook "${id}".`);
    const parsed = parsePlaybookBody(r.body, r.path, r.bodyStartLine);
    const errors = parsed.diagnostics.filter((d) => d.severity === "error");
    if (errors.length) throw new Error(`Playbook ${id} lỗi: ${errors.map((d) => d.message).join("; ")}`);
    return { frontmatter: r.frontmatter as PlaybookFrontmatter, context: parsed.context, steps: parsed.steps };
  };
  return { mgr, registry, runner: new PlaybookRunner(v.root, mgr, loadPlaybook), close: () => ws?.close() };
}

const STEP_ICON: Record<string, string> = { pending: "·", running: "▶", awaiting_approval: "⏸", done: "✓", failed: "✗", skipped: "↷" };

function printRun(r: RunRecord) {
  console.log(`${r.id}  ${r.playbook}  ${r.state}${r.worktreeSession ? `  worktree: ${r.worktreeSession}` : ""}`);
  for (const s of r.steps) {
    const outs = Object.keys(s.outputs).filter((k) => k !== "approved");
    console.log(`  ${STEP_ICON[s.state] ?? "?"} ${s.id.padEnd(12)} ${s.agent}${s.cli ? ` · ${s.cli}` : ""}${s.attempts > 1 ? ` · ${s.attempts} lần` : ""}${s.approved === false ? " · bị từ chối" : ""}${outs.length ? ` · outputs: ${outs.join(", ")}` : ""}${s.error ? ` · lỗi: ${s.error.split("\n")[0]}` : ""}`);
  }
  if (r.state === "awaiting_approval") {
    const s = r.steps.find((x) => x.state === "awaiting_approval")!;
    console.log(`\nBước "${s.id}" chờ duyệt. Kết quả:\n${(s.text ?? "").slice(0, 1500)}\n\nDuyệt: smart playbook approve ${r.id} [--set khóa=giá-trị]   ·   Từ chối: smart playbook reject ${r.id}`);
  }
}

function eventPrinter(json: boolean | undefined) {
  return (step: string, e: SessionEvent) => {
    if (json) console.log(JSON.stringify({ step, ...e }));
    else if (e.type === "tool_call") process.stderr.write(`  [${step}] ⚙ ${e.name}\n`);
    else if (e.type === "error") process.stderr.write(`  [${step}] ✗ ${e.message}\n`);
  };
}

export async function workflowCommand(cmd: string, rest: string[], v: WorkflowValues): Promise<number> {
  const ctx = context(v);
  const docTypes = () => ctx.registry.config.design_docs?.types;
  try {
    switch (cmd) {
      case "playbook":
        return await playbookCommand(ctx, rest, v);
      case "docs": {
        const docs = listDesignDocs(v.root, ctx.registry.config.design_docs?.types);
        if (v.json) console.log(JSON.stringify(docs, null, 2));
        else for (const d of docs) console.log(`${d.type.padEnd(14)} ${d.rel.padEnd(48)} ${d.status ?? ""}  ${d.title}`);
        return 0;
      }
      case "doc":
        return await docCommand(ctx, rest, v);
      case "proposals": {
        const list = new ProposalStore(v.root, { docTypes }).list({ state: (v.state ?? "open") as "open", kind: v.kind as "doc" | undefined });
        if (v.json) console.log(JSON.stringify(list, null, 2));
        else if (!list.length) console.log("Không có đề xuất.");
        else for (const p of list) console.log(`${p.id.padEnd(26)} ${p.kind.padEnd(9)} ${p.path}${p.agent ? `  · ${p.agent}` : ""}${p.rationale ? `  — ${p.rationale.slice(0, 60)}` : ""}`);
        return 0;
      }
      case "proposal": {
        const [sub, id] = rest;
        const store = new ProposalStore(v.root, { docTypes });
        if (!id) throw new Error("Thiếu <id> đề xuất.");
        if (sub === "show") {
          const p = store.get(id);
          const pv = store.preview(p.id);
          if (v.json) console.log(JSON.stringify({ proposal: p, ...pv }, null, 2));
          else console.log(`${p.id} · ${p.kind} · ${p.path} · ${p.state}${p.rationale ? `\n${p.rationale}` : ""}\n\n${pv.diff.split("\n").filter((l) => !l.startsWith("  ")).join("\n")}`);
          return 0;
        }
        if (sub === "accept" || sub === "reject") {
          const p = sub === "accept" ? store.accept(id) : store.reject(id);
          if (v.json) console.log(JSON.stringify(p));
          else console.log(`${p.id}: ${p.state === "accepted" ? `đã ghi vào ${p.path}` : "đã bỏ"}`);
          return 0;
        }
        throw new Error("Dùng: smart proposal show|accept|reject <id>");
      }
      case "sources":
        return sourcesCommand(ctx, rest, v);
    }
    throw new Error(`Lệnh không hợp lệ: ${cmd}`);
  } finally {
    ctx.close();
  }
}

async function playbookCommand(ctx: ReturnType<typeof context>, rest: string[], v: WorkflowValues): Promise<number> {
  const [sub, arg] = rest;
  const { runner } = ctx;
  // An empty id would prefix-match every run, and act on it when there is exactly one.
  if (["show", "approve", "reject", "resume"].includes(sub ?? "") && !arg) throw new Error(`Thiếu <run>: smart playbook ${sub} <run>`);
  const advance = async (id: string, retryFailed = false) => {
    const r = await runner.advance(id, {
      retryFailed,
      onEvent: eventPrinter(v.json),
      onStep: (_run, s) => { if (!v.json) process.stderr.write(`[smart] ${s.id}: ${s.state}\n`); },
    });
    if (v.json) console.log(JSON.stringify(r));
    else printRun(r);
    return r.state === "failed" ? 1 : 0;
  };
  switch (sub) {
    case "run": {
      if (!arg) throw new Error("Dùng: smart playbook run <id> --input khóa=giá-trị …");
      const r = runner.start(arg, parsePairs(v.input));
      if (!v.json) process.stderr.write(`[smart] lần chạy ${r.id}\n`);
      return advance(r.id);
    }
    case "runs": {
      const list = runner.list();
      if (v.json) console.log(JSON.stringify(list, null, 2));
      else if (!list.length) console.log("Chưa có lần chạy nào.");
      else for (const r of list) console.log(`${r.state.padEnd(18)} ${r.id.padEnd(36)} ${r.steps.filter((s) => s.state === "done" || s.state === "skipped").length}/${r.steps.length} bước`);
      return 0;
    }
    case "show": {
      const r = runner.get(arg ?? "");
      if (v.json) console.log(JSON.stringify(r, null, 2));
      else printRun(r);
      return 0;
    }
    case "approve":
      runner.approve(arg ?? "", { edits: parsePairs(v.set), note: v.note });
      return advance(runner.get(arg!).id);
    case "reject":
      runner.reject(arg ?? "", { note: v.note });
      return advance(runner.get(arg!).id);
    case "resume":
      return advance(runner.get(arg ?? "").id, true);
  }
  throw new Error("Dùng: smart playbook run|runs|show|approve|reject|resume");
}

async function docCommand(ctx: ReturnType<typeof context>, rest: string[], v: WorkflowValues): Promise<number> {
  const [sub, path, ...q] = rest;
  if (!path) throw new Error("Thiếu <đường dẫn tài liệu>.");
  const abs = insideRoot(v.root, path);
  const rel = path.replace(/^\.\//, "");
  const source = readFileSync(abs, "utf8");
  if (sub === "messages") {
    const msgs = sequenceMessages(source);
    if (v.json) console.log(JSON.stringify(msgs, null, 2));
    else for (const m of msgs) console.log(`${String(m.index).padStart(3)}  dòng ${m.line}: ${m.from} ${m.arrow} ${m.to}: ${m.text}`);
    return 0;
  }
  if (sub === "threads") {
    const t = new ThreadStore(v.root).list(rel);
    console.log(JSON.stringify(t, null, 2));
    return 0;
  }
  if (sub === "ask") {
    const question = q.join(" ").trim();
    if (!question) throw new Error("Thiếu câu hỏi.");
    if (!v.agent) throw new Error("Thiếu --agent <id>.");
    const lineNo = (name: string, raw: string | undefined, dflt: number) => {
      const n = raw === undefined ? dflt : Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Giá trị không hợp lệ cho ${name}: "${raw}".`);
      return n;
    };
    const lineStart = lineNo("--line", v.line, 1);
    const lineEnd = lineNo("--line-end", v.lineEnd, lineStart);
    if (lineEnd < lineStart) throw new Error("--line-end phải lớn hơn hoặc bằng --line.");
    const anchor = anchorFor(source, lineStart, lineEnd);
    const prompt = askPrompt(rel, source, anchor, question);
    // Read-only question: headless, no worktree (§4.7).
    const s = ctx.mgr.create({ agent: v.agent, prompt, title: `Hỏi: ${rel}:${lineStart}`, cli: v.cli, model: v.model, mode: "headless", isolation: "none" });
    let answer = "";
    const done = await ctx.mgr.runHeadless(s.id, prompt, {
      onEvent: (e) => {
        if (e.type === "text_delta") answer += e.text + "\n";
        if (!v.json) eventPrinter(false)("doc", e);
      },
    });
    const proposals = new ProposalStore(v.root).list({ session: s.id, state: "open" });
    new ThreadStore(v.root).append({ at: new Date().toISOString(), path: rel, anchor, agent: v.agent, question, answer: answer.trim(), session: s.id, proposals: proposals.map((p) => p.id) });
    if (v.json) console.log(JSON.stringify({ session: s.id, state: done.state, answer: answer.trim(), proposals, costUsd: done.usage?.costUsd }));
    else {
      console.log(answer.trim());
      for (const p of proposals) console.log(`\nĐề xuất ${p.id}: smart proposal show ${p.id}  ·  smart proposal accept ${p.id}`);
    }
    return done.state === "failed" ? 1 : 0;
  }
  throw new Error("Dùng: smart doc messages|threads|ask <đường dẫn> …");
}

function sourcesCommand(ctx: ReturnType<typeof context>, rest: string[], v: WorkflowValues): number {
  const all = ctx.registry.config.sources ?? {};
  if (rest[0] === "sync") {
    const names = rest[1] ? [rest[1]] : Object.keys(all).filter((n) => all[n]!.type === "git" && (!v.due || isDue(v.root, n, all[n]!)));
    let failed = 0;
    for (const n of names) {
      const src = all[n];
      if (!src) throw new Error(`Không có bộ nguồn "${n}".`);
      try {
        const st = syncGitSource(v.root, n, src);
        console.log(`${n}: ${st.repos.map((r) => `${r.url}@${r.commit.slice(0, 12)}`).join(", ")}`);
      } catch (e) {
        failed++;
        console.error(`${n}: ${(e as Error).message}`);
      }
    }
    if (!names.length) console.log("Không có bộ nguồn git nào cần đồng bộ.");
    return failed ? 1 : 0;
  }
  const rows = Object.entries(all).map(([name, s]) => {
    const st = s.type === "git" ? readSourceState(v.root, name) : undefined;
    const docs = ctx.registry.list("knowledge").filter((r) => r.source === name).length;
    return { name, type: s.type, trust: s.trust, group: s.group, sync: s.sync, license: s.license, enabled: s.type === "mcp" ? s.enabled === true : true, syncedAt: st?.syncedAt, documents: docs };
  });
  if (v.json) console.log(JSON.stringify(rows, null, 2));
  else for (const r of rows) console.log(`${r.name.padEnd(14)} ${r.type.padEnd(5)} ${r.trust.padEnd(9)} ${r.type === "mcp" ? (r.enabled ? "bật" : "tắt") : `${r.documents} tài liệu`}${r.syncedAt ? ` · đồng bộ ${r.syncedAt}` : r.type === "git" ? " · chưa đồng bộ" : ""}`);
  return 0;
}

/** `smart eval agents` (§11). */
export async function agentEvalCommand(v: WorkflowValues): Promise<number> {
  const ctx = context(v);
  try {
    const report = await runAgentEvals(ctx.mgr, v.root, {
      only: v.only,
      cli: v.cli,
      model: v.model,
      onCase: (r) => {
        if (v.json) return;
        console.log(`${r.pass ? "✓" : "✗"} ${r.file}:${r.name}${r.costUsd !== undefined ? `  $${r.costUsd.toFixed(4)}` : ""}`);
        for (const c of r.checks) if (!c.pass) console.log(`    ✗ ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
      },
    });
    if (v.json) console.log(JSON.stringify(report, null, 2));
    else console.log(`\n${report.passed}/${report.total} kịch bản đạt · chi phí $${report.costUsd.toFixed(4)}`);
    return report.passed === report.total ? 0 : 1;
  } finally {
    ctx.close();
  }
}
