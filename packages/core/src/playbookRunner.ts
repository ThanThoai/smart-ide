/**
 * §8 playbook engine: a resumable state machine stored in `.smart/.runs/playbooks/<run-id>.json`.
 *
 * - steps run in order, each as a headless session (§7.5) on its agent's CLI (or the step's
 *   `runtime` override); steps that edit files share one worktree, so later steps see earlier changes
 * - `{{inputs.x}}` / `{{steps.<id>.<key>}}`: path lookup only, never code
 * - `when`: rendered, then false for "", "false", "0", "null", "undefined"
 * - `checkpoint: approve`: the run stops in `awaiting_approval` until approve / reject
 *   (reject keeps going with `approved: false`, so `when: "{{steps.x.approved}}"` can skip work)
 * - `outputs`: from the MCP tool `set_output`, else from the last ```json block of the answer
 * - `retry: { max }`: a failed session is retried up to `max` more times
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PlaybookFrontmatter } from "@smart-ide/schemas";
import type { PlaybookStep } from "./playbook.js";
import type { SessionEvent } from "./runtime.js";
import type { SessionManager } from "./session/manager.js";

export type StepState = "pending" | "running" | "awaiting_approval" | "done" | "failed" | "skipped";
export type RunState = "running" | "awaiting_approval" | "done" | "failed";

export interface StepRun {
  id: string;
  agent: string;
  cli?: string;
  state: StepState;
  attempts: number;
  sessionIds: string[];
  outputs: Record<string, unknown>;
  text?: string;
  approved?: boolean;
  note?: string;
  error?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface RunRecord {
  id: string;
  playbook: string;
  inputs: Record<string, unknown>;
  state: RunState;
  steps: StepRun[];
  /** Session that owns the shared worktree; review and finish it like any session (§7.5). */
  worktreeSession?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlaybookDef {
  frontmatter: PlaybookFrontmatter;
  context: string;
  steps: PlaybookStep[];
}

// ---------------------------------------------------------------- templates

export function lookup(scope: Record<string, unknown>, path: string): unknown {
  let cur: unknown = scope;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function render(template: string, scope: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, path: string) => {
    const v = lookup(scope, path);
    if (v === undefined || v === null) return "";
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

export function truthy(rendered: string): boolean {
  return !["", "false", "0", "null", "undefined"].includes(rendered.trim().toLowerCase());
}

/** Last ```json block of an answer, as an object. */
export function jsonBlock(text: string): Record<string, unknown> | undefined {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)```/g)];
  for (const b of blocks.reverse()) {
    try {
      const v = JSON.parse(b[1]!);
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      /* try the previous block */
    }
  }
  return undefined;
}

// ---------------------------------------------------------------- runner

export interface AdvanceOptions {
  onEvent?: (step: string, e: SessionEvent) => void;
  onStep?: (run: RunRecord, step: StepRun) => void;
  /** Resume a failed run: the failed step starts again with a fresh retry budget. */
  retryFailed?: boolean;
}

export class PlaybookRunner {
  readonly dir: string;

  constructor(
    readonly root: string,
    private readonly mgr: SessionManager,
    private readonly loadPlaybook: (id: string) => PlaybookDef,
  ) {
    this.dir = join(root, ".smart", ".runs", "playbooks");
  }

  private save(r: RunRecord): RunRecord {
    mkdirSync(this.dir, { recursive: true });
    r.updatedAt = new Date().toISOString();
    const p = join(this.dir, `${r.id}.json`);
    writeFileSync(p + ".tmp", JSON.stringify(r, null, 2));
    renameSync(p + ".tmp", p);
    return r;
  }

  get(id: string): RunRecord {
    if (!id) throw new Error("Thiếu id lần chạy.");
    const p = join(this.dir, `${id}.json`);
    if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8")) as RunRecord;
    const hits = this.list().filter((r) => r.id.startsWith(id));
    if (hits.length === 1) return hits[0]!;
    throw new Error(hits.length ? `"${id}" khớp nhiều lần chạy.` : `Không có lần chạy "${id}".`);
  }

  list(): RunRecord[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(this.dir, f), "utf8")) as RunRecord)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  start(playbookId: string, inputs: Record<string, unknown>): RunRecord {
    const pb = this.loadPlaybook(playbookId);
    inputs = { ...inputs };
    for (const [k, spec] of Object.entries(pb.frontmatter.inputs ?? {})) {
      const dflt = (spec as { default?: unknown }).default;
      if (inputs[k] === undefined && dflt !== undefined) inputs[k] = dflt;
      const required = (spec as { required?: boolean }).required;
      if (required && (inputs[k] === undefined || inputs[k] === "")) throw new Error(`Thiếu input "${k}" của playbook ${playbookId}.`);
    }
    const now = new Date().toISOString();
    return this.save({
      id: `${pb.frontmatter.id}-${now.slice(0, 10).replace(/-/g, "")}-${randomBytes(2).toString("hex")}`,
      playbook: pb.frontmatter.id,
      inputs,
      state: "running",
      steps: pb.steps.map((s) => ({ id: s.id, agent: s.config.agent, cli: s.config.runtime?.cli, state: "pending", attempts: 0, sessionIds: [], outputs: {} })),
      createdAt: now,
      updatedAt: now,
    });
  }

  private scope(run: RunRecord): Record<string, unknown> {
    const steps: Record<string, unknown> = {};
    for (const s of run.steps) steps[s.id] = { ...s.outputs, text: s.text ?? "", state: s.state, ...(s.approved !== undefined ? { approved: s.approved } : {}) };
    return { inputs: run.inputs, steps };
  }

  private prompt(run: RunRecord, pb: PlaybookDef, step: PlaybookStep, index: number): string {
    const scope = this.scope(run);
    const parts = [`[Playbook ${pb.frontmatter.id} · bước ${step.id} (${index + 1}/${pb.steps.length}) · lần chạy ${run.id}]`];
    if (pb.context) parts.push(render(pb.context, scope));
    parts.push(render(step.prompt, scope));
    if (step.config.skills?.length) parts.push(`Dùng skill: ${step.config.skills.join(", ")} (tải bằng tool load_skill).`);
    if (step.config.outputs?.length) {
      const keys = step.config.outputs.join(", ");
      parts.push(
        `Khi xong, gọi tool \`set_output\` của MCP server smart cho từng khóa: ${keys}.` +
          ` Nếu không gọi được tool, kết thúc câu trả lời bằng một khối \`\`\`json chứa các khóa đó.`,
      );
    }
    return parts.join("\n\n");
  }

  /** Runs pending steps until the run waits for approval, finishes, or fails. Safe to call again to resume. */
  async advance(runId: string, opts: AdvanceOptions = {}): Promise<RunRecord> {
    let run = this.get(runId);
    if (run.state === "failed" && opts.retryFailed) {
      for (const s of run.steps) if (s.state === "failed") Object.assign(s, { state: "pending", attempts: 0, error: undefined });
      run.state = "running";
      run = this.save(run);
    }
    if (run.state === "awaiting_approval" || run.state === "done" || run.state === "failed") return run;
    const pb = this.loadPlaybook(run.playbook);
    for (let i = 0; i < pb.steps.length; i++) {
      const def = pb.steps[i]!;
      const step = run.steps.find((s) => s.id === def.id)!;
      if (step.state === "done" || step.state === "skipped") continue;
      if (step.state === "awaiting_approval") {
        run.state = "awaiting_approval";
        return this.save(run);
      }
      if (def.config.when !== undefined && !truthy(render(def.config.when, this.scope(run)))) {
        Object.assign(step, { state: "skipped", endedAt: new Date().toISOString() });
        run = this.save(run);
        opts.onStep?.(run, step);
        continue;
      }
      const max = (def.config.retry?.max ?? 0) + 1;
      // Still `running` in the stored record: the process that ran this step died mid-step
      // (crash, Ctrl-C). That attempt never finished, so it does not use up the retry budget.
      if (step.state === "running") Object.assign(step, { state: "pending", attempts: Math.max(0, step.attempts - 1) });
      while (step.attempts < max) {
        step.attempts++;
        Object.assign(step, { state: "running", startedAt: new Date().toISOString(), error: undefined });
        run = this.save(run);
        opts.onStep?.(run, step);
        let result: Partial<StepRun>;
        try {
          result = await this.runStep(run, pb, def, i, opts);
        } catch (e) {
          result = { state: "failed", error: (e as Error).message };
        }
        Object.assign(step, result, { endedAt: new Date().toISOString() });
        if (result.state !== "failed") break;
      }
      // Only a step that actually completed may let the run move on.
      const ended = step.state as StepState; // Object.assign above is invisible to narrowing
      if (ended !== "done") {
        if (ended !== "failed") Object.assign(step, { state: "failed", error: step.error ?? "bước chưa chạy xong" });
        run.state = "failed";
        run = this.save(run);
        opts.onStep?.(run, step);
        return run;
      }
      if (def.config.checkpoint === "approve") {
        step.state = "awaiting_approval";
        run.state = "awaiting_approval";
        run = this.save(run);
        opts.onStep?.(run, step);
        return run;
      }
      run = this.save(run);
      opts.onStep?.(run, step);
    }
    run.state = "done";
    return this.save(run);
  }

  private async runStep(run: RunRecord, pb: PlaybookDef, def: PlaybookStep, index: number, opts: AdvanceOptions): Promise<Partial<StepRun>> {
    const agent = this.mgr.agent(def.config.agent);
    const isolation = def.config.runtime?.isolation ?? agent.runtime?.isolation ?? (agent.permissions?.edit_file === "deny" ? "none" : "worktree");
    const prompt = this.prompt(run, pb, def, index);
    let session;
    try {
      session = this.mgr.create({
        agent: def.config.agent,
        prompt,
        title: `${run.playbook} · ${def.id}`,
        cli: def.config.runtime?.cli,
        mode: "headless",
        isolation,
        model: def.config.runtime && "model" in def.config.runtime ? String((def.config.runtime as { model?: string }).model) : undefined,
        shareWorktreeOf: isolation === "worktree" ? run.worktreeSession : undefined,
        runId: run.id,
        step: def.id,
      });
    } catch (e) {
      return { state: "failed", error: (e as Error).message };
    }
    const step = run.steps.find((s) => s.id === def.id)!;
    step.sessionIds.push(session.id);
    step.cli = session.cli;
    if (isolation === "worktree" && !run.worktreeSession && session.isolation === "worktree") run.worktreeSession = session.id;
    this.save(run);

    let text = "";
    const done = await this.mgr.runHeadless(session.id, prompt, {
      onEvent: (e) => {
        if (e.type === "text_delta") text += e.text.endsWith("\n") ? e.text : e.text + "\n";
        opts.onEvent?.(def.id, e);
      },
    });
    if (done.state === "failed") {
      const err = this.mgr.store.events(session.id).filter((e) => e.type === "error" || (e.type === "raw" && e.stream === "stderr")).map((e) => ("message" in e ? e.message : "data" in e ? e.data : "")).join("\n");
      return { state: "failed", text, error: err.slice(-2000) || "session lỗi" };
    }
    const fromTool = this.mgr.store.outputs(session.id);
    const fromJson = jsonBlock(text) ?? {};
    const outputs: Record<string, unknown> = {};
    for (const k of def.config.outputs ?? []) {
      if (k in fromTool) outputs[k] = fromTool[k];
      else if (k in fromJson) outputs[k] = fromJson[k];
    }
    for (const [k, v] of Object.entries(fromTool)) if (!(k in outputs)) outputs[k] = v;
    return { state: "done", text: text.trim(), outputs };
  }

  /** Approve the step waiting at a checkpoint; `edits` overwrite its outputs (§8 "sửa output"). */
  approve(runId: string, opts: { edits?: Record<string, unknown>; note?: string } = {}): RunRecord {
    return this.decide(runId, true, opts);
  }

  reject(runId: string, opts: { note?: string } = {}): RunRecord {
    return this.decide(runId, false, opts);
  }

  private decide(runId: string, approved: boolean, opts: { edits?: Record<string, unknown>; note?: string }): RunRecord {
    const run = this.get(runId);
    const step = run.steps.find((s) => s.state === "awaiting_approval");
    if (!step) throw new Error(`Lần chạy ${run.id} không có bước nào đang chờ duyệt.`);
    Object.assign(step, { state: "done", approved, note: opts.note, outputs: { ...step.outputs, ...(opts.edits ?? {}), approved } });
    run.state = "running";
    return this.save(run);
  }
}
