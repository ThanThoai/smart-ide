/**
 * M4/M5 commands: playbooks (§8), design docs (§4.7), proposals (§4.7, §6.4),
 * external sources (§4.6) and agent evals (§11).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  anchorFor,
  askPrompt,
  answerFormatFor,
  loadAnswerFormat,
  runFormatted,
  usageStats,
  checkAnswer,
  breakingChanges,
  checkSpec,
  conclusionOf,
  createDoc,
  createReport,
  DEFAULT_DOC_TYPES,
  diagramMessages,
  isBinaryDoc,
  readPlaybookModel,
  relatedIndex,
  renderPlantUml,
  resolveThread,
  serializePlaybook,
  specKind,
  TemplateStore,
  threadPrompt,
  validatePlaybookModel,
  type DocAnchor,
  type PlaybookModel,
  insideRoot,
  isDue,
  listDesignDocs,
  parsePlaybookBody,
  PlaybookRunner,
  ProposalStore,
  readSourceState,
  Registry,
  runAgentEvals,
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

export const WORKFLOW_COMMANDS = new Set(["playbook", "docs", "doc", "proposals", "proposal", "sources", "report", "templates", "template", "related", "stats"]);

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
  rect?: string;
  image?: string;
  quote?: string;
  format?: string;
  days?: string;
  playbook?: string;
  to?: string;
  text?: string;
  title?: string;
  base?: string;
  scope?: string;
  ext?: string;
  from?: string;
  data?: string;
  file?: string[];
  counts?: boolean;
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
  try {
    switch (cmd) {
      case "playbook":
        return await playbookCommand(ctx, rest, v);
      case "stats": {
        const days = v.days !== undefined ? Number(v.days) : 30;
        if (!Number.isFinite(days) || days < 0) throw new Error("--days phải là số ngày ≥ 0 (0 = toàn bộ).");
        const st = usageStats(v.root, ctx.registry, { days, agent: v.agent, cli: v.cli, playbook: v.playbook });
        if (v.json) {
          console.log(JSON.stringify(st, null, 2));
          return 0;
        }
        const pct = (r: { n: number; of: number; rate: number }) => `${Math.round(r.rate * 100)}% (${r.n}/${r.of})`;
        const o = st.overview;
        console.log(`${days ? `${days} ngày gần nhất` : "Toàn bộ"} · ${o.sessions} session · $${o.costUsd.toFixed(4)}`);
        console.log(`  Session dùng skill:     ${pct(o.skill)}`);
        console.log(`  Session dùng tri thức:  ${pct(o.knowledge)}`);
        console.log(`  Tỉ lệ trích dẫn [kb:]:  ${pct(o.citation)}`);
        console.log(`  Trả lời đúng mẫu:       ${pct(o.format)}`);
        console.log(`  Skill đã dùng:          ${pct(o.skillsUsed)}`);
        console.log(`  Tri thức đã dùng:       ${pct(o.knowledgeUsed)}`);
        if (!o.usageLog) console.log("  (chưa có .smart/.runs/usage.jsonl: kết quả tìm và auto-inject chưa được tính)");
        console.log("\nSkill");
        for (const x of st.skills) console.log(`  ${x.id.padEnd(28)} ${String(x.sessions).padStart(4)} session  ${String(x.loads).padStart(4)} lần nạp${x.known ? "" : "  (đã xóa)"}`);
        console.log("\nTri thức");
        for (const x of st.knowledge) console.log(`  ${x.id.padEnd(28)} ${String(x.sessions).padStart(4)} session  tìm ${x.retrieved} · chèn ${x.injected} · đọc ${x.read} · trích ${x.cited}${x.known ? "" : "  (đã xóa)"}`);
        return 0;
      }
      case "docs": {
        const counts = new ThreadStore(v.root).counts();
        const docs = listDesignDocs(v.root, docTypes(ctx)).map((d) => ({ ...d, threads: counts[d.rel] }));
        if (v.json) console.log(JSON.stringify(docs, null, 2));
        else for (const d of docs) console.log(`${d.type.padEnd(14)} ${d.rel.padEnd(48)} ${d.status ?? ""}  ${d.title}`);
        return 0;
      }
      case "doc":
        return await docCommand(ctx, rest, v);
      case "proposals": {
        const list = new ProposalStore(v.root).list({ state: (v.state ?? "open") as "open", kind: v.kind as "doc" | undefined });
        if (v.json) console.log(JSON.stringify(list, null, 2));
        else if (!list.length) console.log("Không có đề xuất.");
        else for (const p of list) console.log(`${p.id.padEnd(26)} ${p.kind.padEnd(9)} ${p.path}${p.agent ? `  · ${p.agent}` : ""}${p.rationale ? `  — ${p.rationale.slice(0, 60)}` : ""}`);
        return 0;
      }
      case "proposal": {
        const [sub, id] = rest;
        const store = new ProposalStore(v.root);
        if (!id) throw new Error("Thiếu <id> đề xuất.");
        if (sub === "show") {
          const p = store.get(id);
          const pv = store.preview(p.id);
          const warnings = specKind(pv.path, pv.after) ? breakingChanges(pv.path, pv.before, pv.after) : [];
          if (v.json) console.log(JSON.stringify({ proposal: p, ...pv, warnings }, null, 2));
          else console.log(`${p.id} · ${p.kind} · ${p.path} · ${p.state}${p.rationale ? `\n${p.rationale}` : ""}\n\n${pv.diff.split("\n").filter((l) => !l.startsWith("  ")).join("\n")}${warnings.length ? `\n\nThay đổi phá vỡ tương thích:\n${warnings.map((w) => `  ⚠ ${w.message}`).join("\n")}` : ""}`);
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
      case "report": {
        const [sub, template, ...t] = rest;
        if (sub !== "new" || !template) throw new Error("Dùng: smart report new <template> <tiêu đề>");
        const r = createReport(v.root, template, t.join(" ") || v.title || "", { types: docTypes(ctx), userDir: v.noUser ? null : undefined });
        console.log(v.json ? JSON.stringify(r) : `Đã tạo ${r.rel}`);
        return 0;
      }
      case "templates":
      case "template":
        return templateCommand(cmd === "templates" ? ["list"] : rest, v);
      case "related": {
        const idx = relatedIndex(v.root, ctx.registry, docTypes(ctx));
        if (v.json) console.log(JSON.stringify(idx, null, 2));
        else for (const e of idx) console.log(`${e.kind.padEnd(10)} ${e.id.padEnd(40)} ${e.globs.join(", ")}`);
        return 0;
      }
    }
    throw new Error(`Lệnh không hợp lệ: ${cmd}`);
  } finally {
    ctx.close();
  }
}

async function playbookCommand(ctx: ReturnType<typeof context>, rest: string[], v: WorkflowValues): Promise<number> {
  const [sub, arg] = rest;
  const { runner } = ctx;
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
    case "model": {
      // Builder model of an existing playbook (by id), or an empty one.
      const r = arg ? ctx.registry.get("playbook", arg) : undefined;
      if (arg && !r) throw new Error(`Không có playbook "${arg}".`);
      const res = r ? readPlaybookModel(readFileSync(r.path, "utf8"), r.path) : { model: { id: "", description: "", inputs: {}, context: "", steps: [] } as PlaybookModel, diagnostics: [] };
      console.log(JSON.stringify({ ...res, path: r?.path, scope: r?.scope }));
      return 0;
    }
    case "validate":
    case "save": {
      if (!v.data) throw new Error(`Dùng: smart playbook ${sub} --data '<json của PlaybookModel>'`);
      const model = JSON.parse(v.data) as PlaybookModel;
      const errors = validatePlaybookModel(model, ctx.registry.list("agent").map((a) => a.id), new TemplateStore(v.root, v.noUser ? null : undefined).list("answers").map((t) => t.name));
      const text = serializePlaybook(model);
      if (sub === "validate" || errors.length) {
        console.log(JSON.stringify({ ok: !errors.length, errors, text }));
        return errors.length ? 1 : 0;
      }
      const existing = ctx.registry.get("playbook", model.id);
      const path = existing?.scope === "workspace" ? existing.path : join(v.root, ".smart", "playbooks", `${model.id}.md`);
      insideRoot(v.root, path.slice(v.root.length + 1));
      writeFileSync(path, text);
      console.log(JSON.stringify({ ok: true, path, errors: [] }));
      return 0;
    }
  }
  throw new Error("Dùng: smart playbook run|runs|show|approve|reject|resume|model|validate|save");
}

/** Configured doc types on top of the defaults (a type in config.yaml replaces the default of the same name). */
const docTypes = (ctx: ReturnType<typeof context>) => ({ ...DEFAULT_DOC_TYPES, ...ctx.registry.config.design_docs?.types });

function parseRect(raw: string): DocAnchor["rect"] {
  const n = raw.split(",").map(Number);
  if (n.length !== 4 || n.some((x) => !Number.isFinite(x) || x < 0 || x > 1)) throw new Error("--rect cần dạng x,y,w,h (phân số 0–1).");
  return { x: n[0]!, y: n[1]!, w: n[2]!, h: n[3]! };
}

/** `git show <base>:<rel>`, or undefined when the file is new there. */
function gitShow(root: string, base: string, rel: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${base}:${rel}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

async function docCommand(ctx: ReturnType<typeof context>, rest: string[], v: WorkflowValues): Promise<number> {
  const [sub, path, ...q] = rest;
  if (sub === "new") {
    // smart doc new <type> <title…>
    const r = createDoc(v.root, path ?? "", q.join(" ") || v.title || "", { types: docTypes(ctx), userDir: v.noUser ? null : undefined });
    console.log(v.json ? JSON.stringify(r) : `Đã tạo ${r.rel}`);
    return 0;
  }
  if (sub === "check") {
    const docs = listDesignDocs(v.root, docTypes(ctx));
    const targets = path ? [path.replace(/^\.\//, "")] : docs.filter((d) => specKind(d.rel)).map((d) => d.rel);
    const base = v.base ?? "HEAD";
    const results = targets.map((rel) => {
      const text = readFileSync(insideRoot(v.root, rel), "utf8");
      const before = gitShow(v.root, base, rel);
      return { path: rel, kind: specKind(rel, text) ?? null, issues: checkSpec(rel, text), breaking: before === undefined ? [] : breakingChanges(rel, before, text), base };
    });
    if (v.json) console.log(JSON.stringify(results, null, 2));
    else for (const r of results) {
      console.log(`${r.path}${r.kind ? ` (${r.kind})` : " (không phải đặc tả)"}: ${r.issues.length} lỗi/cảnh báo, ${r.breaking.length} thay đổi phá vỡ so với ${base}`);
      for (const i of r.issues) console.log(`  ${i.severity === "error" ? "✗" : "!"} ${i.line ? `dòng ${i.line}: ` : ""}${i.message}`);
      for (const i of r.breaking) console.log(`  ⚠ ${i.line ? `dòng ${i.line}: ` : ""}${i.message}`);
    }
    return results.some((r) => r.issues.some((i) => i.severity === "error")) ? 1 : 0;
  }
  if (sub === "thread") {
    // smart doc thread [show|prompt|resolve] <id>
    if (!path) throw new Error("Thiếu <id> thread.");
    const store = new ThreadStore(v.root);
    const action = path === "resolve" || path === "prompt" || path === "show" ? path : "show";
    const tid = action === path ? q[0] : path;
    if (!tid) throw new Error("Thiếu <id> thread.");
    if (action === "show") {
      const t = store.get(tid);
      console.log(v.json ? JSON.stringify({ ...t, conclusion: conclusionOf(t) }) : `${t.id} · ${t.path} · ${t.agent}\n> ${t.question}\n\n${t.answer}`);
      return 0;
    }
    if (action === "prompt") {
      const t = store.get(tid);
      console.log(v.json ? JSON.stringify({ thread: t.id, agent: t.agent, prompt: threadPrompt(t) }) : threadPrompt(t));
      return 0;
    }
    if (v.to !== "doc" && v.to !== "adr") throw new Error("Dùng: smart doc thread resolve <id> --to doc|adr [--text …] [--title …]");
    const r = resolveThread(v.root, tid, { to: v.to, text: v.text, title: v.title, types: docTypes(ctx), userDir: v.noUser ? null : undefined });
    console.log(v.json ? JSON.stringify(r) : `Đã chốt ${r.thread.id} vào ${r.path}`);
    return 0;
  }
  if (!path) throw new Error("Thiếu <đường dẫn tài liệu>.");
  const abs = insideRoot(v.root, path);
  const rel = path.replace(/^\.\//, "");
  const source = isBinaryDoc(rel) ? "" : readFileSync(abs, "utf8");
  if (sub === "messages") {
    const msgs = diagramMessages(rel, source);
    if (v.json) console.log(JSON.stringify(msgs, null, 2));
    else for (const m of msgs) console.log(`${String(m.index).padStart(3)}  dòng ${m.line}: ${m.from} ${m.arrow} ${m.to}: ${m.text}`);
    return 0;
  }
  if (sub === "render") {
    const pl = (ctx.registry.config.design_docs as { plantuml?: { command?: string; server?: string } } | undefined)?.plantuml;
    const svg = await renderPlantUml(source, { command: pl?.command, server: pl?.server });
    console.log(v.json ? JSON.stringify({ svg }) : svg);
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
    const lineStart = Number(v.line ?? 1);
    const anchor: DocAnchor = v.rect
      ? { line_start: lineStart, line_end: lineStart, rect: parseRect(v.rect), image: v.image, quote: v.quote }
      : anchorFor(source, lineStart, v.lineEnd ? Number(v.lineEnd) : lineStart);
    if (v.image) insideRoot(v.root, v.image);
    const answers = ctx.registry.config.answers as { enabled?: boolean; repair?: boolean } | undefined;
    const fmtName = v.format ?? (answers?.enabled === false ? "none" : answerFormatFor(rel, anchor, source));
    const format = fmtName === "none" ? undefined : loadAnswerFormat(v.root, fmtName, v.noUser ? null : undefined);
    const prompt = askPrompt(rel, source, anchor, question, format);
    // Read-only question: headless, no worktree (§4.7).
    const s = ctx.mgr.create({ agent: v.agent, prompt, title: `Hỏi: ${rel}${v.rect ? " (vùng chọn)" : `:${lineStart}`}`, cli: v.cli, model: v.model, mode: "headless", isolation: "none" });
    const run = await runFormatted(ctx.mgr, s.id, prompt, format, {
      repair: answers?.repair,
      onEvent: (e) => {
        if (!v.json) eventPrinter(false)("doc", e);
      },
    });
    const done = run.done;
    const answer = run.answer;
    const proposals = new ProposalStore(v.root).list({ session: s.id, state: "open" });
    const thread = new ThreadStore(v.root).append({ at: new Date().toISOString(), path: rel, anchor, agent: v.agent, question, answer: answer.trim(), session: s.id, proposals: proposals.map((p) => p.id), ...(run.check ? { format: run.check } : {}) });
    if (v.json) console.log(JSON.stringify({ session: s.id, thread: thread.id, state: done.state, answer: answer.trim(), format: run.check, proposals, costUsd: done.usage?.costUsd }));
    else {
      console.log(answer.trim());
      for (const p of proposals) console.log(`\nĐề xuất ${p.id}: smart proposal show ${p.id}  ·  smart proposal accept ${p.id}`);
      console.log(`\nThread ${thread.id}: smart doc thread resolve ${thread.id} --to doc|adr`);
    }
    return done.state === "failed" ? 1 : 0;
  }
  throw new Error("Dùng: smart doc new|check|messages|render|threads|thread|ask …");
}

function templateCommand(rest: string[], v: WorkflowValues): number {
  const store = new TemplateStore(v.root, v.noUser ? null : undefined);
  const [sub, id] = rest;
  const scope = (v.scope ?? "user") as "user" | "workspace";
  if (scope !== "user" && scope !== "workspace") throw new Error("--scope user|workspace");
  switch (sub) {
    case "list": {
      const list = store.list(v.kind as "docs" | "reports" | "answers" | undefined);
      if (v.json) console.log(JSON.stringify(list, null, 2));
      else for (const t of list) console.log(`${t.id.padEnd(24)} ${t.scope.padEnd(9)} .${t.ext.padEnd(13)} ${t.description ?? ""}${t.shadows.length ? `  (ghi đè ${t.shadows.join(", ")})` : ""}`);
      return 0;
    }
    case "check": {
      if (!id || !v.file?.[0]) throw new Error("Dùng: smart template check answers/<mẫu> --file <câu trả lời.md>");
      const f = loadAnswerFormat(v.root, id, v.noUser ? null : undefined);
      const c = checkAnswer(readFileSync(resolve(v.root, v.file[0]), "utf8"), f);
      if (v.json) console.log(JSON.stringify(c));
      else console.log(c.ok ? `Đúng mẫu ${f.id} (${c.words} từ)` : `Chưa đúng mẫu ${f.id}: ${[c.missing.length ? `thiếu ${c.missing.join(", ")}` : "", c.tooLong ? `${c.words} từ > ${f.maxWords}` : ""].filter(Boolean).join("; ")}`);
      return c.ok ? 0 : 1;
    }
    case "show": {
      const t = id ? store.get(id, v.scope as "user" | undefined) : undefined;
      if (!t) throw new Error(`Không có template "${id ?? ""}".`);
      if (v.json) console.log(JSON.stringify({ ...t.info, body: t.body }));
      else process.stdout.write(t.body);
      return 0;
    }
    case "new":
    case "edit": {
      // new: create from --from (or the effective template of the same id, or blank); edit: make
      // sure a copy exists in the scope (copy-on-write from the built-in), print its path.
      if (!id) throw new Error(`Dùng: smart template ${sub} <docs/<loại>|reports/<tên>> [--scope user|workspace]`);
      const own = store.get(id, scope);
      if (sub === "edit" && own) {
        console.log(v.json ? JSON.stringify({ path: own.info.path }) : own.info.path);
        return 0;
      }
      if (sub === "new" && own) throw new Error(`Đã có template "${id}" ở phạm vi ${scope}.`);
      const from = v.from ? store.get(v.from) : store.get(id);
      if (v.from && !from) throw new Error(`Không có template "${v.from}".`);
      const body = v.text ?? from?.body ?? (id.startsWith("reports/") ? "# {{title}}\n\nNgày: {{date}}\n" : "# {{title}}\n");
      const path = store.save(id, body, { scope, ext: v.ext ?? from?.info.ext });
      console.log(v.json ? JSON.stringify({ path }) : path);
      return 0;
    }
    case "delete": {
      if (!id) throw new Error("Dùng: smart template delete <id> [--scope user|workspace]");
      const path = store.remove(id, scope);
      console.log(v.json ? JSON.stringify({ path }) : `Đã xóa ${path}`);
      return 0;
    }
  }
  throw new Error("Dùng: smart templates | smart template show|new|edit|delete <id>");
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
