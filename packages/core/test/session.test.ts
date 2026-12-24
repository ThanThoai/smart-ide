import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claudeCode,
  claudeStreamParser,
  codex,
  codexJsonParser,
  Registry,
  SessionManager,
  type SessionEvent,
} from "../src/index.js";
import { makeWorkspace } from "./helpers.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-cli.mjs", import.meta.url));
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

const AGENTS = {
  "agents/coder.md": `---
id: coder
description: Code
runtime: { cli: claude-code }
permissions: { edit_file: allow }
---
Bạn là coder.
`,
  "agents/analyst.md": `---
id: analyst
description: Read only
runtime: { cli: codex, isolation: none }
model: { name: gpt-5.5 }
---
Bạn chỉ đọc.
`,
  "agents/readonly.md": `---
id: readonly
description: No edits, no shell
runtime: { cli: claude-code }
permissions: { edit_file: deny, run_terminal: deny }
---
Chỉ đọc.
`,
  "agents/readonly-codex.md": `---
id: readonly-codex
description: No edits, no shell, on Codex
runtime: { cli: codex }
permissions: { edit_file: deny, run_terminal: deny }
---
Chỉ đọc.
`,
  "config.yaml": "worktree:\n  setup: [\"touch .setup-ran\"]\n",
};

function gitRepo(): string {
  const root = makeWorkspace(AGENTS);
  writeFileSync(join(root, ".gitignore"), ".smart/.runs/\n.smart/.index/\n");
  writeFileSync(join(root, "app.txt"), "v1\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: root, env: { ...process.env, ...GIT_ENV } });
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  return root;
}

let home: string;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "smart-home-"));
  for (const [k, v] of Object.entries({ ...GIT_ENV, SMART_HOME: home, SMART_CLI_CLAUDE_CODE: FAKE })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
});

const SMART = ["/usr/bin/env", "smart-bin"];

describe("adapters (§7.4)", () => {
  it("claude-code: prompt first, session id, MCP config, hooks, edit permission", () => {
    const root = gitRepo();
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "coder", prompt: "Thêm phân trang" });
    const ctx = mgr.context(s);
    const cmd = claudeCode.terminal(ctx, s.prompt);
    expect(cmd.args[0]).toBe("Thêm phân trang");
    expect(cmd.args).toContain("--session-id");
    expect(cmd.args[cmd.args.indexOf("--session-id") + 1]).toBe(s.nativeId);
    expect(cmd.args[cmd.args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(cmd.args[cmd.args.indexOf("--allowedTools") + 1]).toBe("mcp__smart");
    expect(cmd.cwd).toBe(s.cwd);
    expect(cmd.env.SMART_SESSION).toBe(s.id);
    expect(cmd.env.CLAUDECODE).toBeUndefined();
    const mcp = JSON.parse(readFileSync(cmd.args[cmd.args.indexOf("--mcp-config") + 1]!, "utf8"));
    expect(mcp.mcpServers.smart.args).toEqual(["smart-bin", "mcp", "--root", root, "--agent", "coder", "--session", s.id]);
    const settings = JSON.parse(readFileSync(cmd.args[cmd.args.indexOf("--settings") + 1]!, "utf8"));
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].command).toContain(`context --root`);
    expect(settings.hooks.Stop[0].hooks[0].command).toContain(`notify --root`);
    const sys = cmd.args[cmd.args.indexOf("--append-system-prompt") + 1]!;
    expect(sys).toContain("Bạn là coder.");
    expect(sys).toContain("search_knowledge");
    // Once started, the same session is resumed instead of re-created.
    const resumed = claudeCode.terminal(mgr.context({ ...s, started: true }));
    expect(resumed.args.slice(0, 2)).toEqual(["--resume", s.nativeId]);
  });

  it("codex: -c overrides for MCP, instructions, notify; no files in the worktree", () => {
    const root = gitRepo();
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "analyst", prompt: "Đọc kiến trúc" });
    expect(s.isolation).toBe("none");
    expect(s.cwd).toBe(root);
    const cmd = codex.headless(mgr.context(s), "Đọc kiến trúc");
    expect(cmd.args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(cmd.args).toContain('mcp_servers.smart.args=["smart-bin","mcp","--root",' + JSON.stringify(root) + ',"--agent","analyst","--session",' + JSON.stringify(s.id) + "]");
    expect(cmd.args.find((a) => a.startsWith("developer_instructions="))).toContain("Bạn chỉ đọc.");
    expect(cmd.args.find((a) => a.startsWith("notify="))).toContain('"--state","idle"');
    expect(cmd.args[cmd.args.indexOf("-m") + 1]).toBe("gpt-5.5");
    expect(cmd.args.slice(-2)).toEqual(["--", "Đọc kiến trúc"]);
    const resumed = codex.terminal(mgr.context({ ...s, started: true, nativeId: "th_1" }));
    expect(resumed.args.slice(0, 2)).toEqual(["resume", "th_1"]);
  });

  it("deny permissions become CLI restrictions; what a CLI cannot enforce is a validate warning", () => {
    const root = gitRepo();
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const ro = mgr.create({ agent: "readonly", prompt: "Đọc" });
    expect(ro.isolation).toBe("none");
    for (const cmd of [claudeCode.terminal(mgr.context(ro), "Đọc"), claudeCode.headless(mgr.context(ro), "Đọc")]) {
      expect(cmd.args[cmd.args.indexOf("--disallowedTools") + 1]).toBe("Edit,Write,MultiEdit,NotebookEdit,Bash");
      expect(cmd.args).not.toContain("--permission-mode");
    }
    const rc = mgr.create({ agent: "readonly-codex", prompt: "Đọc" });
    for (const cmd of [codex.terminal(mgr.context(rc), "Đọc"), codex.headless(mgr.context(rc), "Đọc")]) {
      expect(cmd.args[cmd.args.indexOf("--sandbox") + 1]).toBe("read-only");
    }
    // An agent without a deny gets no restriction flags.
    const coder = mgr.create({ agent: "coder", prompt: "x" });
    expect(claudeCode.terminal(mgr.context(coder), "x").args).not.toContain("--disallowedTools");

    const warnings = new Registry(root, { userDir: null }).load().diagnostics.filter((d) => /deny không được CLI/.test(d.message));
    expect(warnings.map((d) => d.message)).toEqual([expect.stringContaining('permissions.run_terminal: deny không được CLI "codex"')]);
    expect(warnings[0]!.severity).toBe("warning");
  });

  it("parses Claude stream-json and Codex JSONL into SessionEvents", () => {
    const c = claudeStreamParser();
    const ev: SessionEvent[] = [
      ...c(JSON.stringify({ type: "system", subtype: "init", session_id: "abc" })),
      ...c(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "1", name: "mcp__smart__search_knowledge", input: { query: "redis" } }] } })),
      ...c(JSON.stringify({ type: "result", is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 2 } })),
    ];
    expect(ev).toContainEqual({ type: "backend_session", nativeId: "abc" });
    expect(ev).toContainEqual({ type: "tool_call", id: "1", name: "mcp__smart__search_knowledge", args: { query: "redis" } });
    expect(ev).toContainEqual({ type: "usage", input: 10, output: 2, cached: 7, costUsd: 0.01 });

    const x = codexJsonParser();
    const ev2: SessionEvent[] = [
      ...x(JSON.stringify({ type: "thread.started", thread_id: "th_9" })),
      ...x(JSON.stringify({ type: "item.started", item: { id: "i1", type: "mcp_tool_call", server: "smart", tool: "search_knowledge", arguments: { query: "x" } } })),
      ...x(JSON.stringify({ type: "item.completed", item: { id: "i2", type: "file_change", changes: [{ path: "a.ts", kind: "update" }] } })),
      ...x(JSON.stringify({ type: "item.completed", item: { id: "i3", type: "agent_message", text: "xong" } })),
      ...x(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 4 } })),
    ];
    expect(ev2).toContainEqual({ type: "backend_session", nativeId: "th_9" });
    expect(ev2).toContainEqual({ type: "tool_call", id: "i1", name: "mcp__smart__search_knowledge", args: { query: "x" } });
    expect(ev2).toContainEqual({ type: "files_changed", paths: ["a.ts"] });
    expect(ev2).toContainEqual({ type: "text_delta", text: "xong" });
    expect(ev2.at(-1)).toEqual({ type: "done", stopReason: "end" });
  });
});

describe("session lifecycle (§7.5)", () => {
  it("worktree → headless run → review → merge keeps the branch", async () => {
    const root = gitRepo();
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "coder", prompt: "Viết fake" });
    expect(s.branch).toBe(`smart/${s.id}`);
    expect(s.cwd.startsWith(join(home, "worktrees"))).toBe(true);
    expect(existsSync(join(s.cwd, ".setup-ran"))).toBe(true); // worktree.setup
    const events: SessionEvent[] = [];
    const r = await mgr.runHeadless(s.id, "Viết fake", { onEvent: (e) => events.push(e) });
    expect(r.state).toBe("review");
    expect(r.usage).toMatchObject({ input: 12, output: 5 });
    expect(events).toContainEqual({ type: "files_changed", paths: ["fake.txt"] });
    expect(mgr.store.events(s.id).length).toBe(events.length);
    expect(mgr.changes(s.id).map((c) => c.path).sort()).toEqual([".setup-ran", "fake.txt"]);
    expect(mgr.diff(s.id)).toContain("+Viết fake");
    expect(existsSync(join(root, "fake.txt"))).toBe(false); // main checkout untouched

    // Follow-up resumes the same native session.
    await mgr.runHeadless(s.id, "Thêm nữa");
    const log = mgr.store.events(s.id).filter((e) => e.type === "backend_session");
    expect(new Set(log.map((e) => (e as { nativeId: string }).nativeId)).size).toBe(1);

    expect(mgr.defaultFinish(s.id)).toBe("merge"); // no remote
    const done = mgr.finish(s.id, "merge");
    expect(done).toMatchObject({ state: "done", outcome: "merged" });
    expect(readFileSync(join(root, "fake.txt"), "utf8")).toBe("Thêm nữa\n");
    expect(existsSync(s.cwd)).toBe(false);
    expect(execFileSync("git", ["branch", "--list", s.branch!], { cwd: root, encoding: "utf8" })).toContain(s.branch);
  });

  it("discard removes worktree and branch; notify maps idle → review/idle", () => {
    const root = gitRepo();
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "coder", isolation: "worktree" });
    expect(mgr.notify(s.id, "blocked").state).toBe("blocked");
    writeFileSync(join(s.cwd, "x.txt"), "x");
    expect(mgr.notify(s.id.slice(0, 6), "idle").state).toBe("review");
    const d = mgr.finish(s.id, "discard");
    expect(d.outcome).toBe("discarded");
    expect(existsSync(s.cwd)).toBe(false);
    expect(execFileSync("git", ["branch", "--list", s.branch!], { cwd: root, encoding: "utf8" }).trim()).toBe("");
    expect(() => mgr.finish(s.id, "merge")).toThrow(/đã kết thúc/);
  });

  it("a failing worktree.setup leaves no worktree, branch or session behind", () => {
    const root = gitRepo();
    writeFileSync(join(root, ".smart/config.yaml"), 'worktree:\n  setup: ["echo boom >&2; exit 7"]\n');
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    expect(() => mgr.create({ agent: "coder", prompt: "x" })).toThrow(/worktree\.setup lỗi ở lệnh `echo boom >&2; exit 7`: boom/);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8" });
    expect(git("branch", "--list", "smart/*").trim()).toBe("");
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(mgr.store.list()).toEqual([]);
    expect(existsSync(join(root, ".smart/.runs")) ? readdirSync(join(root, ".smart/.runs")) : []).toEqual([]);
  });

  it("a conflicting merge is aborted: main checkout untouched, session still finishable", () => {
    const root = gitRepo();
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "coder", isolation: "worktree" });
    writeFileSync(join(s.cwd, "app.txt"), "from session\n");
    writeFileSync(join(root, "app.txt"), "from main\n");
    const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
    git("commit", "-q", "-am", "main moved");
    const head = git("rev-parse", "HEAD");

    expect(() => mgr.finish(s.id, "merge")).toThrow(/xung đột ở: app\.txt/);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(readFileSync(join(root, "app.txt"), "utf8")).toBe("from main\n");
    expect(existsSync(join(root, ".git/MERGE_HEAD"))).toBe(false);
    // Session, worktree and branch (with the work committed) are all still there.
    expect(mgr.store.get(s.id)!.state).not.toBe("done");
    expect(readFileSync(join(s.cwd, "app.txt"), "utf8")).toBe("from session\n");
    expect(mgr.finish(s.id, "discard").outcome).toBe("discarded");
  });

  it("refuses worktree isolation outside git and api backend", () => {
    const root = makeWorkspace({ ...AGENTS, "agents/api.md": "---\nid: api\ndescription: x\nruntime: { backend: api }\n---\n" });
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    expect(() => mgr.create({ agent: "coder" })).toThrow(/git repo/);
    expect(() => mgr.create({ agent: "api" })).toThrow(/backend api/);
    expect(() => mgr.create({ agent: "coder", cli: "aider" })).toThrow(/Chưa có adapter cho CLI "aider"/);
  });
});
