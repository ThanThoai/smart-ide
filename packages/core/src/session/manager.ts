/**
 * §7.5 session lifecycle: create (worktree + adapter files), headless runs,
 * state updates from CLI hooks, review diff, and finishing (merge / PR / discard).
 */
import { execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createInterface } from "node:readline";
import { AgentFrontmatter } from "@smart-ide/schemas";
import { Registry, type RegistryOptions } from "../registry.js";
import type { SessionEvent } from "../runtime.js";
import { getAdapter, type AdapterContext, type AgentDef, type LaunchCommand } from "./adapters.js";
import { changedFiles, commitAll, createWorktree, diff, git, GitError, removeWorktree, repoInfo, tryGit, worktreePath, type ChangedFile } from "./git.js";
import { newSessionId, SessionStore, smartHome, type SessionMode, type SessionRecord, type SessionState } from "./store.js";

export interface CreateSessionOptions {
  agent: string;
  prompt?: string;
  title?: string;
  cli?: string;
  mode?: SessionMode;
  isolation?: "worktree" | "none";
  model?: string;
  /** Run inside an existing session's worktree instead of creating one (playbook steps, §8). */
  shareWorktreeOf?: string;
  runId?: string;
  step?: string;
}

export interface SessionManagerOptions extends RegistryOptions {
  /** argv prefix that runs the `smart` CLI (hooks and MCP call back into it). */
  smart: string[];
  /** Builds the auto-inject block (§6.2) for prompts smartd sends itself. */
  injector?: (prompt: string, agentId: string) => string;
}

export type FinishHow = "merge" | "pr" | "discard";

export class SessionManager {
  readonly store: SessionStore;
  private registry?: Registry;

  constructor(readonly root: string, private opts: SessionManagerOptions) {
    this.store = new SessionStore(root);
  }

  private reg(): Registry {
    if (!this.registry) {
      this.registry = new Registry(this.root, this.opts);
      this.registry.load();
    }
    return this.registry;
  }

  agent(id: string): AgentDef {
    const r = this.reg().get("agent", id);
    if (!r) throw new Error(`Không có agent "${id}". Có: ${this.reg().list("agent").map((a) => a.id).join(", ") || "(trống)"}.`);
    const fm = AgentFrontmatter.safeParse(r.frontmatter);
    if (!fm.success) throw new Error(`Agent "${id}" có frontmatter không hợp lệ (chạy smart validate).`);
    return { ...fm.data, body: r.body };
  }

  adapter(cli: string) {
    return getAdapter(cli, this.reg().config.cli_adapters ?? {});
  }

  context(s: SessionRecord): AdapterContext {
    return { session: s, agent: this.agent(s.agent), smart: this.opts.smart, runDir: this.store.runDir(s.id), envAllow: this.reg().config.session?.env?.allow };
  }

  create(o: CreateSessionOptions): SessionRecord {
    const agent = this.agent(o.agent);
    const rt = agent.runtime;
    if (rt?.backend === "api") throw new Error(`Agent "${o.agent}" dùng backend api, chưa có trong M3–M4 (§15.1).`);
    const cli = o.cli ?? rt?.cli ?? "claude-code";
    const adapter = this.adapter(cli);
    const mode = o.mode ?? rt?.mode ?? "terminal";
    const canEdit = agent.permissions?.edit_file !== "deny";
    const isolation = o.isolation ?? rt?.isolation ?? (canEdit ? "worktree" : "none");
    const title = (o.title ?? o.prompt ?? o.agent).split("\n")[0]!.slice(0, 80);
    const id = newSessionId(title);
    const now = new Date().toISOString();
    const s: SessionRecord = {
      id, title, agent: o.agent, cli, mode, isolation, state: "running",
      root: this.root, cwd: this.root, prompt: o.prompt, model: o.model, createdAt: now, updatedAt: now,
      runId: o.runId, step: o.step,
    };

    let created: { repoRoot: string; path: string; branch: string } | undefined;
    const owner = o.shareWorktreeOf ? this.store.get(o.shareWorktreeOf) : undefined;
    if (o.shareWorktreeOf && !owner) throw new Error(`Không có session "${o.shareWorktreeOf}".`);
    if (owner && owner.isolation === "worktree") {
      // Same worktree and branch as the owner; the owner session is the one that is reviewed and finished.
      Object.assign(s, { isolation: "worktree", cwd: owner.cwd, repoRoot: owner.repoRoot, branch: owner.branch, baseBranch: owner.baseBranch, baseCommit: owner.baseCommit, sharesWorktreeOf: owner.id });
    } else if (isolation === "worktree") {
      const repo = repoInfo(this.root);
      if (!repo) throw new Error("isolation: worktree cần một git repo có ít nhất một commit (hoặc dùng --isolation none).");
      s.repoRoot = repo.root;
      s.baseBranch = repo.branch;
      s.baseCommit = repo.head;
      s.branch = `smart/${id}`;
      s.cwd = worktreePath(smartHome(), repo.root, id);
      createWorktree(repo.root, s.cwd, s.branch, repo.head);
      created = { repoRoot: repo.root, path: s.cwd, branch: s.branch };
    }
    try {
      if (created) {
        for (const cmd of this.reg().config.worktree?.setup ?? []) {
          try {
            execFileSync("/bin/sh", ["-c", cmd], { cwd: s.cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          } catch (e) {
            const err = e as { stderr?: string; status?: number | null };
            throw new Error(`worktree.setup lỗi ở lệnh \`${cmd}\`: ${String(err.stderr ?? "").trim().slice(-2000) || `exit ${err.status ?? "?"}`}`);
          }
        }
      }
      // Checked before anything is written, so a refused session leaves no record behind.
      this.assertCwdFree(s);
      adapter.prepare(this.context(s));
      return this.store.save(s);
    } catch (e) {
      // Nothing refers to this session yet: do not leave an orphan worktree, branch or run dir behind.
      if (created) removeWorktree(created.repoRoot, created.path, { deleteBranch: created.branch });
      rmSync(this.store.runDir(id), { recursive: true, force: true });
      throw e;
    }
  }

  /**
   * For CLIs configured through files in the cwd (`writesIntoCwd`): make those files describe
   * this session before it launches, and refuse to launch next to another session of the same
   * CLI that is mid-turn in the same directory, since the two would overwrite each other's config.
   */
  private claimCwd(s: SessionRecord) {
    if (!this.assertCwdFree(s)) return;
    this.adapter(s.cli).prepare(this.context(s));
  }

  /** False when the CLI needs no files in the cwd; throws when another session of it is mid-turn there. */
  private assertCwdFree(s: SessionRecord): boolean {
    if (!this.adapter(s.cli).writesIntoCwd) return false;
    const other = this.store.list().find((o) => o.id !== s.id && o.cli === s.cli && o.cwd === s.cwd && o.started && (o.state === "running" || o.state === "blocked"));
    if (other) {
      throw new Error(`Session ${other.id} (${s.cli}) đang chạy trong cùng thư mục ${s.cwd}; ${s.cli} cấu hình qua file trong thư mục đó nên hai session sẽ ghi đè nhau. Chờ nó xong, kết thúc nó (smart done ${other.id}), hoặc dùng --isolation worktree.`);
    }
    return true;
  }

  /** First prompt as sent by smartd: CLIs without a prompt hook get the auto-inject block prepended. */
  private firstPrompt(s: SessionRecord, prompt: string | undefined): string | undefined {
    if (!prompt || !this.adapter(s.cli).injectFirstPrompt || !this.opts.injector) return prompt;
    const block = this.opts.injector(prompt, s.agent);
    return block ? `${block}\n\n${prompt}` : prompt;
  }

  /** Terminal command: first start, or resume when the CLI already ran. */
  terminalCommand(s: SessionRecord, prompt?: string): LaunchCommand {
    this.claimCwd(s);
    const cmd = this.adapter(s.cli).terminal(this.context(s), s.started ? prompt : this.firstPrompt(s, prompt ?? s.prompt));
    this.store.update(s.id, { started: true, state: "running" });
    return cmd;
  }

  /** Run one headless turn (first prompt, or a follow-up via resume). */
  async runHeadless(
    id: string,
    prompt: string,
    opts: { onEvent?: (e: SessionEvent) => void; signal?: AbortSignal } = {},
  ): Promise<SessionRecord> {
    let s = this.store.get(id)!;
    const adapter = this.adapter(s.cli);
    this.claimCwd(s);
    const cmd = adapter.headless(this.context(s), s.started ? prompt : this.firstPrompt(s, prompt)!);
    s = this.store.update(id, { started: true, state: "running" });
    const parse = adapter.parser();
    const child = spawn(cmd.file, cmd.args, { cwd: cmd.cwd, env: cmd.env, stdio: [cmd.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"], signal: opts.signal });
    if (cmd.stdin !== undefined) child.stdin!.end(cmd.stdin);
    const emit = (e: SessionEvent) => {
      this.store.appendEvent(id, e);
      if (e.type === "backend_session" && e.nativeId !== s.nativeId) s = this.store.update(id, { nativeId: e.nativeId });
      if (e.type === "usage") {
        const u = s.usage ?? { input: 0, output: 0, cached: 0, costUsd: 0 };
        s = this.store.update(id, {
          usage: { input: u.input + e.input, output: u.output + e.output, cached: (u.cached ?? 0) + (e.cached ?? 0), costUsd: (u.costUsd ?? 0) + (e.costUsd ?? 0) },
        });
      }
      opts.onEvent?.(e);
    };
    const stderr: string[] = [];
    child.stderr!.on("data", (d) => stderr.push(String(d)));
    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => parse(line).forEach(emit));
    const code = await new Promise<number | null>((res) => {
      child.on("error", (e) => {
        emit({ type: "error", message: e.message });
        res(-1);
      });
      child.on("close", (c) => res(c));
    });
    if (stderr.length) emit({ type: "raw", stream: "stderr", data: stderr.join("").slice(-4000) });
    if (code !== 0) {
      return this.store.update(id, { state: "failed" });
    }
    return this.store.update(id, { state: this.settledState(this.store.get(id)!) });
  }

  /** After a turn: `review` if the worktree has changes, else `idle`. */
  private settledState(s: SessionRecord): SessionState {
    if (s.isolation === "worktree" && s.baseCommit) {
      try {
        if (changedFiles(s.cwd, s.baseCommit).length) return "review";
      } catch {
        /* worktree gone */
      }
    }
    return "idle";
  }

  /** Called by CLI hooks (`smart notify`). */
  notify(id: string, state: "idle" | "blocked" | "running", extra: { nativeId?: string } = {}): SessionRecord {
    const s = this.store.resolve(id);
    if (s.state === "done") return s;
    const next = state === "idle" ? this.settledState(s) : state;
    this.store.appendEvent(s.id, { type: "status", state });
    return this.store.update(s.id, { state: next, ...(extra.nativeId && !s.nativeId ? { nativeId: extra.nativeId } : {}) });
  }

  changes(id: string): ChangedFile[] {
    const s = this.store.resolve(id);
    if (!s.baseCommit) return [];
    return changedFiles(s.cwd, s.baseCommit);
  }

  diff(id: string, opts: { stat?: boolean } = {}): string {
    const s = this.store.resolve(id);
    if (!s.baseCommit) return "";
    return diff(s.cwd, s.baseCommit, opts);
  }

  /** Review comments sent back to the agent (§7.5 "Yêu cầu sửa"). */
  static feedbackPrompt(comments: string[]): string {
    return ["Phản hồi review cho thay đổi của bạn trong session này. Hãy sửa theo từng ý:", ...comments.map((c, i) => `${i + 1}. ${c}`)].join("\n");
  }

  /** Default for the "Kết thúc…" dialog (§15.1 #5). */
  defaultFinish(id: string): FinishHow {
    const s = this.store.resolve(id);
    const forced = this.reg().config.session?.on_done;
    if (forced === "pr" || forced === "merge") return forced;
    const repo = s.repoRoot ? repoInfo(s.repoRoot) : undefined;
    return repo?.remotes.length ? "pr" : "merge";
  }

  finish(id: string, how: FinishHow, opts: { message?: string; remote?: string } = {}): SessionRecord {
    const s = this.store.resolve(id);
    if (s.state === "done") throw new Error(`Session ${s.id} đã kết thúc.`);
    if (s.isolation !== "worktree" || !s.repoRoot || !s.branch || s.sharesWorktreeOf) {
      // The cwd outlives the session (the workspace itself, or a worktree owned by another session).
      try {
        this.adapter(s.cli).cleanup?.(this.context(s));
      } catch {
        /* agent or adapter no longer defined: nothing to clean with */
      }
      return this.store.update(s.id, { state: "done", outcome: how === "discard" ? "discarded" : undefined });
    }
    const message = opts.message ?? `${s.title}\n\nSmart IDE session ${s.id} (agent ${s.agent}, ${s.cli}).`;
    if (how === "discard") {
      removeWorktree(s.repoRoot, s.cwd, { deleteBranch: s.branch });
      return this.store.update(s.id, { state: "done", outcome: "discarded" });
    }
    commitAll(s.cwd, message);
    if (how === "merge") {
      const repo = repoInfo(s.repoRoot);
      if (!repo) throw new Error("Không đọc được repo gốc.");
      if (s.baseBranch && repo.branch !== s.baseBranch) {
        throw new Error(`Repo gốc đang ở nhánh "${repo.branch ?? "(detached)"}", cần chuyển về "${s.baseBranch}" trước khi merge.`);
      }
      try {
        git(s.repoRoot, ["merge", "--no-ff", "-m", `Merge ${s.branch}: ${s.title}`, s.branch]);
      } catch (e) {
        // Never leave the user's checkout half-merged. The session keeps its worktree and
        // branch (already committed above), so it can be fixed and finished again, or sent as a PR.
        const conflicts = (tryGit(s.repoRoot, ["diff", "--name-only", "--diff-filter=U"]) ?? "").split("\n").filter(Boolean);
        if (tryGit(s.repoRoot, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])) tryGit(s.repoRoot, ["merge", "--abort"]);
        if (conflicts.length) throw new Error(`Merge ${s.branch} vào ${s.baseBranch ?? repo.branch ?? "nhánh gốc"} bị xung đột ở: ${conflicts.join(", ")}. Đã hủy merge; repo gốc không thay đổi, session vẫn còn để sửa.`);
        throw new Error(`Không merge được ${s.branch}: ${e instanceof GitError ? e.stderr.trim() || e.message : (e as Error).message}. Repo gốc không thay đổi, session vẫn còn.`);
      }
      removeWorktree(s.repoRoot, s.cwd);
      return this.store.update(s.id, { state: "done", outcome: "merged" });
    }
    // pr
    const remote = opts.remote ?? "origin";
    git(s.repoRoot, ["push", "-u", remote, s.branch]);
    const title = message.split("\n")[0]!;
    const body = message.split("\n").slice(1).join("\n").trim() || title;
    const args = ["pr", "create", "--head", s.branch, "--title", title, "--body", body];
    if (s.baseBranch) args.push("--base", s.baseBranch);
    const url = execFileSync("gh", args, { cwd: s.repoRoot, encoding: "utf8" }).trim();
    removeWorktree(s.repoRoot, s.cwd);
    return this.store.update(s.id, { state: "done", outcome: "pr", prUrl: url });
  }
}
