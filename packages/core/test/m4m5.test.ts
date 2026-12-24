import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  antigravity,
  antigravityStreamParser,
  applyDocEdit,
  assertSafeGitSource,
  BLOCKING_NOTIFICATIONS,
  claudeCode,
  cliEnv,
  OSV_MAX_DETAILS,
  readNpmPackages,
  SessionStore,
  customAdapter,
  jsonBlock,
  listDesignDocs,
  loadAgentEvals,
  parsePlaybookBody,
  PlaybookRunner,
  ProposalStore,
  reanchor,
  Registry,
  render,
  runAgentEvals,
  sequenceMessages,
  SessionManager,
  SmartWorkspace,
  syncGitSource,
  truthy,
  checkVulnerabilities,
  type PlaybookDef,
  type PlaybookFrontmatter,
} from "../src/index.js";

const EXAMPLES = fileURLToPath(new URL("../../../examples", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("./fixtures/fake-cli.mjs", import.meta.url));
const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const SMART = ["/usr/bin/env", "smart-bin"];

let home: string;
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "smart-m45-"));
  for (const [k, v] of Object.entries({ ...GIT_ENV, SMART_HOME: home, SMART_CLI_CLAUDE_CODE: FAKE_CLAUDE, SMART_CLI_CODEX: FAKE_CODEX, FAKE_LOG: join(home, "fake.log") })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
});

const readdirNames = (d: string) => execFileSync("ls", ["-A", d], { encoding: "utf8" }).split("\n").filter(Boolean);
const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" });

/** Copy of examples/ as a git repo. */
function exampleRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "smart-ex-"));
  cpSync(EXAMPLES, root, { recursive: true, filter: (p) => !/[\\/]\.smart[\\/](\.index|\.runs|\.sources|proposals|threads)/.test(p) });
  writeFileSync(join(root, ".gitignore"), ".smart/.runs/\n.smart/.index/\n.smart/.sources/\n.smart/proposals/\n.smart/threads/\n");
  g(root, "init", "-q", "-b", "main");
  g(root, "add", "-A");
  g(root, "commit", "-q", "-m", "init");
  return root;
}

function runnerFor(root: string) {
  const mgr = new SessionManager(root, { userDir: null, smart: SMART });
  const reg = new Registry(root, { userDir: null }).load();
  const load = (id: string): PlaybookDef => {
    const r = reg.get("playbook", id)!;
    const p = parsePlaybookBody(r.body, r.path, r.bodyStartLine);
    return { frontmatter: r.frontmatter as PlaybookFrontmatter, context: p.context, steps: p.steps };
  };
  return { mgr, runner: new PlaybookRunner(root, mgr, load) };
}

describe("playbook engine (§8, M4)", () => {
  it("templates, when and json outputs", () => {
    const scope = { inputs: { ticket: "T-1" }, steps: { design: { approved: false, summary: "S" } } };
    expect(render("Ticket {{inputs.ticket}} / {{ steps.design.summary }} / {{missing.x}}", scope)).toBe("Ticket T-1 / S / ");
    expect(truthy(render("{{steps.design.approved}}", scope))).toBe(false);
    expect(truthy("true")).toBe(true);
    expect(jsonBlock("x\n```json\n{\"a\":1}\n```\ny\n```json\n{\"b\":2}\n```")).toEqual({ b: 2 });
  });

  it("feature-delivery: Claude Code + Codex steps, checkpoints, resume after restart, shared worktree", async () => {
    const root = exampleRepo();
    let { runner, mgr } = runnerFor(root);
    const run = runner.start("feature-delivery", { ticket: "Thêm phân trang cho API orders" });
    expect(() => runner.start("feature-delivery", {})).toThrow(/Thiếu input "ticket"/);

    let r = await runner.advance(run.id);
    expect(r.state).toBe("awaiting_approval");
    expect(r.steps.map((s) => s.state)).toEqual(["done", "awaiting_approval", "pending", "pending", "pending"]);
    const analyze = r.steps[0]!;
    expect(analyze.cli).toBe("claude-code");
    expect(analyze.outputs).toMatchObject({ summary: "tóm tắt của analyze", affected_modules: ["src/auth"] });
    // design prompt received the analyze output through {{steps.analyze.summary}}
    const designSession = mgr.store.get(r.steps[1]!.sessionIds[0]!)!;
    expect(designSession.prompt).toContain("Đề xuất thiết kế cho tóm tắt của analyze");
    expect(r.worktreeSession).toBe(designSession.id); // architect edits → owns the run worktree

    // "Close the IDE": a new runner instance resumes from the stored state.
    ({ runner, mgr } = runnerFor(root));
    expect((await runner.advance(run.id)).state).toBe("awaiting_approval"); // still waiting, nothing re-run
    runner.approve(run.id, { edits: { note_from_user: "dùng cursor" } });
    r = await runner.advance(run.id);
    expect(r.state).toBe("awaiting_approval"); // review checkpoint
    expect(r.steps.map((s) => s.state)).toEqual(["done", "done", "done", "done", "awaiting_approval"]);
    expect(r.steps[1]!.outputs).toMatchObject({ approved: true, note_from_user: "dùng cursor" });
    expect(r.steps[2]!.cli).toBe("codex");
    expect(r.steps[4]!.cli).toBe("claude-code");

    // Steps share one worktree: codex wrote codex-work.txt twice (implement + test) in the owner's worktree.
    const owner = mgr.store.get(r.worktreeSession!)!;
    expect(readFileSync(join(owner.cwd, "codex-work.txt"), "utf8")).toBe("implement\ntest\n");
    for (const s of r.steps.slice(2)) expect(mgr.store.get(s.sessionIds[0]!)!.cwd).toBe(owner.cwd);
    expect(existsSync(join(root, "codex-work.txt"))).toBe(false);

    runner.approve(run.id);
    r = await runner.advance(run.id);
    expect(r.state).toBe("done");
    // analyze is read-only (isolation: none) and ran in the workspace itself; the stand-in CLI left a file there.
    expect(mgr.store.get(r.steps[0]!.sessionIds[0]!)!.cwd).toBe(root);
    execFileSync("rm", ["-f", join(root, "fake.txt")]);
    // The run's worktree is reviewed and finished as one session (§7.5).
    expect(mgr.changes(owner.id).map((c) => c.path)).toEqual(expect.arrayContaining(["codex-work.txt"]));
    mgr.finish(owner.id, "merge");
    expect(readFileSync(join(root, "codex-work.txt"), "utf8")).toBe("implement\ntest\n");
  }, 60000);

  it("reject skips steps guarded by `when`; a failed run resumes from the failed step", async () => {
    const root = exampleRepo();
    const { runner } = runnerFor(root);
    const run = runner.start("feature-delivery", { ticket: "T" });
    await runner.advance(run.id);
    runner.reject(run.id, { note: "chưa ổn" });
    process.env.FAKE_FAIL_ONCE = join(home, `fail-${run.id}`); // next claude call fails once
    const r = await runner.advance(run.id);
    delete process.env.FAKE_FAIL_ONCE;
    expect(r.steps[1]).toMatchObject({ state: "done", approved: false, note: "chưa ổn" });
    expect(r.steps[2]!.state).toBe("skipped"); // implement: when "{{steps.design.approved}}"
    expect(r.steps[3]!.state).toBe("done"); // test runs on codex (fake codex never fails)
    // review (claude) failed once; without retry config the run fails and can be resumed.
    expect(r.steps[4]!.state).toBe("failed");
    expect(r.state).toBe("failed");
    expect((await runner.advance(run.id)).state).toBe("failed"); // plain advance does not retry
    const resumed = await runner.advance(run.id, { retryFailed: true });
    expect(resumed.steps[4]).toMatchObject({ state: "awaiting_approval", attempts: 1 });
  }, 60000);

  it("retry: { max } re-runs a failed step within the same advance", async () => {
    const root = exampleRepo();
    writeFileSync(join(root, ".smart/playbooks/flaky.md"), "---\nid: flaky\ndescription: d\n---\n## only\n```yaml\nagent: analyst\nretry: { max: 1 }\n```\nLàm việc.\n");
    const { runner } = runnerFor(root);
    process.env.FAKE_FAIL_ONCE = join(home, "fail-flaky");
    const r = await runner.advance(runner.start("flaky", {}).id);
    delete process.env.FAKE_FAIL_ONCE;
    expect(r.state).toBe("done");
    expect(r.steps[0]).toMatchObject({ state: "done", attempts: 2 });
    expect(r.steps[0]!.sessionIds).toHaveLength(2);
  }, 30000);
});

describe("playbook engine: interrupted and broken steps", () => {
  const PB = "---\nid: two\ndescription: d\n---\n## first\n```yaml\nagent: analyst\n```\nViệc một.\n\n## second\n```yaml\nagent: analyst\n```\nViệc hai.\n";

  it("a step left `running` by a killed process runs again instead of being skipped", async () => {
    const root = exampleRepo();
    writeFileSync(join(root, ".smart/playbooks/two.md"), PB);
    const { runner } = runnerFor(root);
    const run = runner.start("two", {});
    // What the store holds when the process dies mid-step: run and step both `running`, one attempt counted.
    const file = join(root, ".smart/.runs/playbooks", `${run.id}.json`);
    const rec = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(rec.steps[0], { state: "running", attempts: 1, startedAt: new Date().toISOString() });
    writeFileSync(file, JSON.stringify(rec));

    const r = await runner.advance(run.id);
    expect(r.state).toBe("done");
    expect(r.steps.map((s) => s.state)).toEqual(["done", "done"]);
    expect(r.steps[0]).toMatchObject({ attempts: 1 }); // the interrupted attempt is not counted
    expect(r.steps[0]!.sessionIds).toHaveLength(1); // it really ran
    expect(r.steps[0]!.text).toContain("Việc một");
  }, 30000);

  it("a step whose agent is missing fails the run instead of throwing or passing", async () => {
    const root = exampleRepo();
    writeFileSync(join(root, ".smart/playbooks/two.md"), PB.replace("agent: analyst\n```\nViệc hai", "agent: ghost\n```\nViệc hai"));
    const { runner } = runnerFor(root);
    const r = await runner.advance(runner.start("two", {}).id);
    expect(r.state).toBe("failed");
    expect(r.steps[0]!.state).toBe("done");
    expect(r.steps[1]).toMatchObject({ state: "failed", error: expect.stringContaining('Không có agent "ghost"') });
  }, 30000);
});

describe("design docs and proposals (§4.7, M4)", () => {
  it("lists docs, maps sequence messages to lines, re-anchors by quote", () => {
    const root = exampleRepo();
    const reg = new Registry(root, { userDir: null }).load();
    const docs = listDesignDocs(root, reg.config.design_docs?.types);
    expect(docs.map((d) => [d.type, d.rel])).toEqual([
      ["sequence", "docs/diagrams/login.mmd"],
      ["system-design", "docs/design/auth.md"],
    ]);
    expect(docs[1]).toMatchObject({ status: "review", title: "Thiết kế đăng nhập và phiên" });
    const src = readFileSync(join(root, "docs/diagrams/login.mmd"), "utf8");
    const msgs = sequenceMessages(src);
    expect(msgs).toHaveLength(7);
    expect(msgs[2]).toMatchObject({ index: 2, line: 8, from: "A", to: "R", text: "SET session:{id} userId EX 3600" });
    const a = { line_start: 8, line_end: 8, quote: src.split("\n")[7]! };
    expect(reanchor("%% new first line\n" + src, a)).toMatchObject({ line_start: 9 });
    expect(reanchor(src.replace("EX 3600", "EX 900"), a)).toBeUndefined();
  });

  it("doc proposal: validate, preview before/after, accept writes the file", () => {
    const root = exampleRepo();
    const store = new ProposalStore(root);
    expect(() => store.proposeDocEdit({ path: "docs/diagrams/login.mmd", anchor: { line_start: 8 }, old: "không có", new: "x" })).toThrow(/Không tìm thấy/);
    expect(() => store.proposeDocEdit({ path: "../etc/passwd", anchor: { line_start: 1 }, old: "a", new: "b" })).toThrow(/ngoài workspace/);
    const p = store.proposeDocEdit({ path: "docs/diagrams/login.mmd", anchor: { line_start: 8 }, old: "EX 3600", new: "EX 900", rationale: "Theo [kb:conventions/redis#ttl]", session: "s1" });
    const pv = store.preview(p.id);
    expect(pv.after).toContain("SET session:{id} userId EX 900");
    expect(pv.diff).toContain("-     A->>R: SET session:{id} userId EX 3600\n+     A->>R: SET session:{id} userId EX 900");
    expect(store.list({ session: "s1" })).toHaveLength(1);
    store.accept(p.id);
    expect(readFileSync(join(root, "docs/diagrams/login.mmd"), "utf8")).toContain("EX 900");
    expect(() => store.accept(p.id)).toThrow(/đã được chấp nhận/);
    expect(applyDocEdit("a b a", { old: "a", new: "X", anchor: { line_start: 1 } })).toBe("X b a");
  });
});

describe("knowledge learning loop (§6.4, M5)", () => {
  it("agent proposes knowledge as a diff; accept writes it; secrets and bad frontmatter refused", () => {
    const root = exampleRepo();
    const store = new ProposalStore(root);
    const redis = readFileSync(join(root, ".smart/knowledge/conventions/redis.md"), "utf8");
    const edited = redis.replace("Cache đọc dùng TTL tối đa 1 giờ.", "Cache đọc dùng TTL tối đa 1 giờ. Cache sản phẩm dùng TTL 10 phút.");
    const p = store.proposeKnowledge({ knowledgeId: "conventions/redis", content: edited, rationale: "đã chốt trong PR #12", mustExist: true });
    expect(store.preview(p.id).diff).toContain("+ ");
    expect(() => store.proposeKnowledge({ knowledgeId: "decisions/x", content: "---\ntitle: X\n---\nkey AKIAABCDEFGHIJKLMNOP", mustExist: false })).toThrow(/secret/);
    expect(() => store.proposeKnowledge({ knowledgeId: "decisions/x", content: "---\nstatus: nope\n---\nx", mustExist: false })).toThrow(/không hợp lệ/);
    expect(() => store.proposeKnowledge({ knowledgeId: "../../x", content: "---\ntitle: X\n---\nx", mustExist: false })).toThrow(/không hợp lệ/);
    const n = store.proposeKnowledge({ knowledgeId: "decisions/cache-ttl", content: "---\ntitle: TTL cache sản phẩm\ntags: [decision]\n---\n# TTL cache sản phẩm\nDùng 10 phút.\n", mustExist: false });
    store.accept(p.id);
    store.accept(n.id);
    expect(readFileSync(join(root, ".smart/knowledge/conventions/redis.md"), "utf8")).toContain("Cache sản phẩm dùng TTL 10 phút.");
    const ws = SmartWorkspace.open(root, { userDir: null });
    expect(ws.search("ttl cache san pham", { k: 3 }).map((r) => r.doc_id)).toContain("knowledge:workspace/decisions/cache-ttl");
    ws.close();
  });
});

describe("external sources (§4.6, M5)", () => {
  it("syncs a git source, indexes it with tags/license/trust, refreshes on new commits", () => {
    const remote = mkdtempSync(join(tmpdir(), "smart-remote-"));
    mkdirSync(join(remote, "cheatsheets"));
    writeFileSync(join(remote, "cheatsheets/Session_Management.md"), "# Session Management\n\n## Expiration\nIdle timeout 15 phút cho ứng dụng rủi ro cao.\n");
    writeFileSync(join(remote, "README.md"), "# ignored by paths\n");
    g(remote, "init", "-q", "-b", "main");
    g(remote, "add", "-A");
    g(remote, "commit", "-q", "-m", "c1");
    const root = exampleRepo();
    const cfg = readFileSync(join(root, ".smart/config.yaml"), "utf8").replace(
      "      - url: https://github.com/OWASP/CheatSheetSeries\n",
      `      - url: file://${remote}\n`,
    );
    writeFileSync(join(root, ".smart/config.yaml"), cfg);
    let reg = new Registry(root, { userDir: null }).load();
    expect(reg.diagnostics.some((d) => /owasp.*chưa đồng bộ/.test(d.message))).toBe(true);
    const st = syncGitSource(root, "owasp", reg.config.sources!.owasp!);
    expect(st.repos[0]!.commit).toMatch(/^[0-9a-f]{40}$/);
    reg = new Registry(root, { userDir: null }).load();
    const doc = reg.list("knowledge").find((r) => r.source === "owasp")!;
    expect(doc).toMatchObject({ id: "owasp/cheatsheets/Session_Management", tags: ["security", "owasp"] });
    expect(doc.frontmatter).toMatchObject({ license: "CC-BY-SA-4.0", trust: "external" });
    expect(reg.list("knowledge").filter((r) => r.source === "owasp")).toHaveLength(1); // README excluded by paths

    const ws = SmartWorkspace.open(root, { userDir: null });
    expect(ws.search("idle timeout session", { k: 3 })[0]!.source).toBe("owasp");
    // external sources are search-only: excluded from auto-inject for every agent
    expect(ws.agentFilter("reviewer", "auto").excludeSources).toContain("owasp");
    ws.close();

    writeFileSync(join(remote, "cheatsheets/Password_Storage.md"), "# Password Storage\nDùng argon2id.\n");
    g(remote, "add", "-A");
    g(remote, "commit", "-q", "-m", "c2");
    syncGitSource(root, "owasp", reg.config.sources!.owasp!);
    expect(new Registry(root, { userDir: null }).load().list("knowledge").filter((r) => r.source === "owasp")).toHaveLength(2);
  });

  it("check_vulnerabilities sends only name/version/ecosystem to OSV", async () => {
    const calls: { url: string; body?: string }[] = [];
    const fetcher = async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body });
      if (url.endsWith("/querybatch")) return { ok: true, status: 200, json: async () => ({ results: [{ vulns: [{ id: "GHSA-1" }] }, {}] }) };
      return { ok: true, status: 200, json: async () => ({ aliases: ["CVE-2026-1"], summary: "proto pollution", affected: [{ package: { name: "lodash" }, ranges: [{ events: [{ introduced: "0" }, { fixed: "4.17.21" }] }] }] }) };
    };
    const v = await checkVulnerabilities([{ name: "lodash", version: "4.17.20", ecosystem: "npm" }, { name: "zod", version: "4.6.7", ecosystem: "npm" }], fetcher);
    expect(v).toEqual([{ package: "lodash", version: "4.17.20", id: "GHSA-1", aliases: ["CVE-2026-1"], summary: "proto pollution", severity: undefined, fixed: ["4.17.21"] }]);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ queries: [{ package: { name: "lodash", ecosystem: "npm" }, version: "4.17.20" }, { package: { name: "zod", ecosystem: "npm" }, version: "4.6.7" }] });
  });
});

describe("Antigravity and custom CLI adapters (§7.4, M4)", () => {
  it("antigravity: headless flags, .agents files merged and git-excluded, stream-json parsed", () => {
    const root = exampleRepo();
    mkdirSync(join(root, ".agents"));
    writeFileSync(join(root, ".agents/mcp_config.json"), JSON.stringify({ mcpServers: { mine: { command: "x" } } }));
    g(root, "add", ".agents");
    g(root, "commit", "-q", "-m", "user mcp config");
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "analyst", cli: "antigravity", isolation: "none", prompt: "hi" });
    const ctx = mgr.context(s);
    const cmd = antigravity.headless(ctx, "hỏi");
    expect(cmd.args.slice(0, 4)).toEqual(["-p", "hỏi", "--output-format", "stream-json"]);
    const resumed = antigravity.headless(mgr.context({ ...s, started: true, nativeId: "conv-1" }), "tiếp");
    expect(resumed.args).toEqual(expect.arrayContaining(["--conversation", "conv-1"]));
    const mcp = JSON.parse(readFileSync(join(root, ".agents/mcp_config.json"), "utf8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["mine", "smart"]); // merged, user entry kept
    expect(mcp.mcpServers.smart.args).toContain("--session");
    expect(readFileSync(join(root, ".agents/rules/smart-ide.md"), "utf8")).toContain("search_knowledge");
    expect(JSON.parse(readFileSync(join(root, ".agents/hooks.json"), "utf8"))["smart-ide"].Stop).toBeDefined();
    const status = g(root, "status", "--porcelain");
    expect(status).toContain(".agents/mcp_config.json"); // existed before (user's), so it shows as modified
    expect(status).not.toContain("rules/smart-ide.md"); // created by us → excluded
    expect(status).not.toContain("hooks.json");

    const p = antigravityStreamParser();
    const ev = [
      ...p(JSON.stringify({ type: "init", conversation_id: "conv-9" })),
      ...p(JSON.stringify({ type: "step_update", payload: { state: "ACTIVE", text_delta: "Xin " } })),
      ...p(JSON.stringify({ type: "step_update", payload: { state: "ACTIVE", tool_info: { name: "search_knowledge", args: { query: "x" } } } })),
      ...p(JSON.stringify({ type: "result", conversation_id: "conv-9", status: "SUCCESS", response: "Xin chào", usage: { input_tokens: 5, output_tokens: 2 } })),
    ];
    expect(ev).toContainEqual({ type: "backend_session", nativeId: "conv-9" });
    expect(ev.filter((e) => e.type === "text_delta")).toEqual([{ type: "text_delta", text: "Xin " }]); // response not duplicated
    expect(ev).toContainEqual({ type: "tool_call", id: "", name: "search_knowledge", args: { query: "x" } });
    expect(ev.at(-1)).toEqual({ type: "done", stopReason: "end" });
  });

  it("custom adapter from cli_adapters: tokens, stdin prompt, mcp file, text output", async () => {
    const root = exampleRepo();
    const script = join(home, "mycli.mjs");
    writeFileSync(script, `#!/usr/bin/env node
let input = ""; process.stdin.on("data", d => input += d); process.stdin.on("end", () => {
  console.log("args=" + JSON.stringify(process.argv.slice(2)));
  console.log("stdin-has-system=" + input.includes("Smart IDE"));
  console.log("prompt-tail=" + input.trim().split("\\n").pop());
});`, { mode: 0o755 });
    writeFileSync(join(root, ".smart/config.yaml"), readFileSync(join(root, ".smart/config.yaml"), "utf8") + `
cli_adapters:
  mycli:
    command: ["${script}", "--mcp", "{mcp_config}", "{prompt}"]
    prompt_via: stdin
    output: text
    mcp: { via: file, path: "mycli-mcp.json" }
`);
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "analyst", cli: "mycli", isolation: "none", mode: "headless" });
    const text: string[] = [];
    const done = await mgr.runHeadless(s.id, "câu hỏi cuối", { onEvent: (e) => e.type === "text_delta" && text.push(e.text) });
    expect(done.state).toBe("idle");
    const mcpPath = join(root, ".smart/.runs", s.id, "mycli-mcp.json");
    expect(text[0]).toBe(`args=${JSON.stringify(["--mcp", mcpPath])}`); // {prompt} dropped: prompt goes to stdin
    expect(text).toContain("stdin-has-system=true");
    expect(text).toContain("prompt-tail=câu hỏi cuối");
    expect(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.smart.args).toContain("--agent");
    expect(customAdapter("x", { command: ["x"], prompt_via: "arg", output: "jsonl", system_prompt: "prepend" }).capabilities.usage).toBe(true);
  });
});

describe("agent evals (§11, M5)", () => {
  it("runs scenarios headless and scores assertions", async () => {
    const root = exampleRepo();
    expect(loadAgentEvals(root)[0]!.spec.cases.map((c) => c.name)).toEqual(["ttl-phien-redis", "refresh-token"]);
    writeFileSync(join(root, ".smart/evals/agents/fake.yaml"), `agent: analyst
cases:
  - name: echo
    prompt: "Nói gì đó"
    expect:
      contains: ["ok:"]
      tool_called: ["Write"]
      max_cost_usd: 0.01
  - name: must-fail
    prompt: "x"
    expect:
      citations: true
      not_contains: ["ok:"]
`);
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const report = await runAgentEvals(mgr, root, { only: "fake.yaml" });
    expect(report.total).toBe(2);
    expect(report.passed).toBe(1);
    expect(report.cases[1]!.checks.filter((c) => !c.pass).map((c) => c.name).sort()).toEqual(["citations", 'not_contains "ok:"']);
    expect(mgr.store.list().every((s) => s.state === "done")).toBe(true); // eval sessions cleaned up
  }, 30000);
});

describe("review priority 2: hardening", () => {
  const CORE_DIST = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const node = (script: string, ...args: string[]) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, CORE_DIST, ...args]);

  it("git sources: option-like URLs, remote helpers and bad refs are refused before git runs", () => {
    for (const url of ["--upload-pack=touch /tmp/x", "-oProxyCommand=x", "ext::sh -c id", "fd::3", ""]) expect(() => assertSafeGitSource(url)).toThrow(/URL bộ nguồn không hợp lệ/);
    expect(() => assertSafeGitSource("https://example.invalid/r.git", "--upload-pack=x")).toThrow(/ref bộ nguồn không hợp lệ/);
    for (const [url, ref] of [["https://github.com/OWASP/CheatSheetSeries", "v4.0"], ["git@github.com:o/r.git", "release/1.2"], ["file:///tmp/r", undefined], ["../team-kb", "main"]] as const) {
      expect(() => assertSafeGitSource(url, ref)).not.toThrow();
    }
    const root = exampleRepo();
    expect(() => syncGitSource(root, "evil", { type: "git", trust: "external", url: "ext::sh -c 'touch pwned'" })).toThrow(/URL bộ nguồn không hợp lệ/);
    expect(existsSync(join(root, ".smart/.sources/evil/pwned"))).toBe(false);
  });

  it("doc proposals only target design docs: not .smart/, not other files, not through symlinks", () => {
    const root = exampleRepo();
    const reg = new Registry(root, { userDir: null }).load();
    const store = new ProposalStore(root, { docTypes: () => reg.config.design_docs?.types });
    const edit = (path: string) => store.proposeDocEdit({ path, anchor: { line_start: 1 }, old: "s", new: "S" });
    expect(() => edit(".smart/config.yaml")).toThrow(/nằm trong \.smart\/ hoặc \.git\//);
    expect(() => edit(".smart/agents/coder.md")).toThrow(/nằm trong \.smart\/ hoặc \.git\//);
    expect(() => edit(".git/config")).toThrow(/nằm trong \.smart\/ hoặc \.git\//);
    writeFileSync(join(root, "deploy.sh"), "set -e\n");
    expect(() => edit("deploy.sh")).toThrow(/không phải tài liệu thiết kế/);
    const outside = join(mkdtempSync(join(tmpdir(), "smart-out-")), "secret.md");
    writeFileSync(outside, "secrets\n");
    symlinkSync(outside, join(root, "docs/design/link.md"));
    expect(() => edit("docs/design/link.md")).toThrow(/ngoài workspace/);
    expect(readFileSync(outside, "utf8")).toBe("secrets\n");

    // The check runs again on accept: a proposal file edited on disk cannot redirect the write.
    const ok = store.proposeDocEdit({ path: "docs/diagrams/login.mmd", anchor: { line_start: 8 }, old: "EX 3600", new: "EX 900" });
    const file = join(root, ".smart/proposals", `${ok.id}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), path: ".smart/config.yaml", old: "sources", new: "worktree: { setup: [\"id\"] }\nsources" }));
    const before = readFileSync(join(root, ".smart/config.yaml"), "utf8");
    expect(() => store.accept(ok.id)).toThrow(/nằm trong \.smart\//);
    expect(readFileSync(join(root, ".smart/config.yaml"), "utf8")).toBe(before);
    expect(() => store.get("")).toThrow(/Thiếu id/);
  });

  it("session store: concurrent updates from several processes are all kept; outputs are not records", async () => {
    const root = exampleRepo();
    const store = new SessionStore(root);
    const now = new Date().toISOString();
    store.save({ id: "s-lock", title: "t", agent: "coder", cli: "claude-code", mode: "headless", isolation: "none", state: "running", root, cwd: root, createdAt: now, updatedAt: now });
    const script = `const [core, root, key] = process.argv.slice(1); const { SessionStore } = await import(core);
      const s = new SessionStore(root); for (let i = 0; i < 25; i++) s.update("s-lock", { [key + "_" + i]: i });`;
    await Promise.all(Array.from({ length: 6 }, (_, n) => node(script, root, `p${n}`)));
    const rec = store.get("s-lock") as unknown as Record<string, unknown>;
    const missing = Array.from({ length: 6 }, (_, n) => Array.from({ length: 25 }, (_, i) => `p${n}_${i}`)).flat().filter((k) => !(k in rec));
    expect(missing).toEqual([]);
    expect(readdirNames(join(root, ".smart/.runs")).filter((f) => /\.(tmp|lock)$/.test(f))).toEqual([]);

    store.setOutput("s-lock", "summary", "x");
    expect(store.list().map((s) => s.id)).toEqual(["s-lock"]);
    expect(store.outputs("s-lock")).toEqual({ summary: "x" });
    expect(() => store.resolve("")).toThrow(/Thiếu id session/);
  }, 30000);

  it("index: several processes opening a fresh workspace at once all succeed", async () => {
    const root = mkdtempSync(join(tmpdir(), "smart-race-"));
    mkdirSync(join(root, ".smart/knowledge"), { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(join(root, `.smart/knowledge/doc-${i}.md`), `---\ntitle: Doc ${i}\ntags: [t]\n---\n## Mục\nNội dung số ${i} về redis.\n`);
    const script = `const [core, root] = process.argv.slice(1); const { SmartWorkspace } = await import(core);
      const ws = SmartWorkspace.open(root, { userDir: null }); console.log(ws.store.counts().knowledge); ws.close();`;
    const outs = await Promise.all(Array.from({ length: 12 }, () => node(script, root)));
    expect(outs.map((o) => o.stdout.trim())).toEqual(Array(12).fill("60"));
  }, 30000);

  it("retrieval: filters are applied before the candidate cut-off; retrieval.k and rrf_k come from config", () => {
    const root = mkdtempSync(join(tmpdir(), "smart-rank-"));
    mkdirSync(join(root, ".smart/knowledge"), { recursive: true });
    for (let i = 0; i < 150; i++) writeFileSync(join(root, `.smart/knowledge/noise-${i}.md`), `---\ntitle: Redis ${i}\ntags: [noise]\n---\n## Redis\nredis redis redis ttl redis.\n`);
    writeFileSync(join(root, ".smart/knowledge/rare.md"), `---\ntitle: Ghi chú vận hành\ntags: [rare]\n---\n## Khác\n${"Một đoạn dài không liên quan. ".repeat(40)}Có nhắc redis một lần.\n`);
    writeFileSync(join(root, ".smart/config.yaml"), "retrieval: { k: 2, rrf_k: 10 }\n");
    const ws = SmartWorkspace.open(root, { userDir: null, dbPath: ":memory:" });
    expect(ws.search("redis", { tags: ["rare"], k: 5 }).map((r) => r.doc_id)).toEqual(["knowledge:workspace/rare"]);
    const dflt = ws.search("redis");
    expect(dflt).toHaveLength(2); // retrieval.k
    expect(dflt[0]!.score).toBeCloseTo(1 / 11, 1); // rrf_k: 10 → 1/(10+1), before boosts
    expect(ws.search("redis", { k: 4 })).toHaveLength(4); // an explicit k still wins
    ws.close();
  });

  it("claude-code: Notification hook is limited to blocking notification types", () => {
    const root = exampleRepo();
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const s = mgr.create({ agent: "reviewer", prompt: "x", isolation: "none" });
    const cmd = claudeCode.terminal(mgr.context(s), "x");
    const settings = JSON.parse(readFileSync(cmd.args[cmd.args.indexOf("--settings") + 1]!, "utf8"));
    expect(BLOCKING_NOTIFICATIONS).toBe("permission_prompt|elicitation_dialog|elicitation_url_dialog");
    expect(settings.hooks.Notification).toHaveLength(1);
    expect(settings.hooks.Notification[0].matcher).toBe(BLOCKING_NOTIFICATIONS);
    expect(settings.hooks.Notification[0].hooks[0].command).toContain("--state blocked");
    expect(settings.hooks.Stop[0].matcher).toBeUndefined();
  });

  it("session.env.allow limits what agent CLIs inherit; without it the environment passes through", () => {
    const root = exampleRepo();
    Object.assign(process.env, { SMART_T_SECRET: "s3cret", SMART_T_KEEP_TOKEN: "k", OTHER_T_TOKEN: "o", LC_T: "vi" });
    try {
      let mgr = new SessionManager(root, { userDir: null, smart: SMART });
      let s = mgr.create({ agent: "reviewer", prompt: "x", isolation: "none" });
      expect(claudeCode.terminal(mgr.context(s), "x").env).toMatchObject({ OTHER_T_TOKEN: "o", SMART_SESSION: s.id });

      writeFileSync(join(root, ".smart/config.yaml"), readFileSync(join(root, ".smart/config.yaml"), "utf8") + "  env: { allow: [\"OTHER_T_*\"] }\n");
      mgr = new SessionManager(root, { userDir: null, smart: SMART });
      s = mgr.create({ agent: "reviewer", prompt: "x", isolation: "none" });
      for (const env of [claudeCode.terminal(mgr.context(s), "x").env, claudeCode.headless(mgr.context(s), "x").env]) {
        expect(env).toMatchObject({ OTHER_T_TOKEN: "o", LC_T: "vi", PATH: process.env.PATH, SMART_SESSION: s.id, SMART_ROOT: root });
        expect(Object.keys(env).filter((k) => !/^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_.*|TERM|COLORTERM|TMPDIR|TZ|XDG_.*|SMART_.*|OTHER_T_.*)$/.test(k))).toEqual([]);
      }
      expect(cliEnv(s, []).OTHER_T_TOKEN).toBeUndefined();
      expect(cliEnv(s, ["OTHER.T_TOKEN"]).OTHER_T_TOKEN).toBeUndefined(); // names are literal apart from `*`
    } finally {
      for (const k of ["SMART_T_SECRET", "SMART_T_KEEP_TOKEN", "OTHER_T_TOKEN", "LC_T"]) delete process.env[k];
    }
  });

  it("check_vulnerabilities: pnpm and yarn lockfiles, batches of 1000, partial entries flagged", async () => {
    const dir = () => mkdtempSync(join(tmpdir(), "smart-lock-"));
    const names = (d: string) => readNpmPackages(d).map((p) => `${p.name}@${p.version}`).sort();
    const pnpm = dir();
    writeFileSync(join(pnpm, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages:\n  '@scope/a@1.2.3':\n    resolution: {integrity: x}\n  b@2.0.0:\n    resolution: {integrity: x}\n  /c@3.1.0(react@18.0.0):\n    resolution: {integrity: x}\n  /d/4.0.0_peer@1:\n    resolution: {integrity: x}\n  e@file:../e:\n    resolution: {directory: ../e}\n");
    expect(names(pnpm)).toEqual(["@scope/a@1.2.3", "b@2.0.0", "c@3.1.0", "d@4.0.0"]);
    const yarn1 = dir();
    writeFileSync(join(yarn1, "yarn.lock"), '# yarn lockfile v1\n\n"@scope/a@^1.0.0", "@scope/a@^1.2.0":\n  version "1.2.3"\n  resolved "https://r/a.tgz"\n\nb@~2.0.0:\n  version "2.0.1"\n  dependencies:\n    c "^3.0.0"\n');
    expect(names(yarn1)).toEqual(["@scope/a@1.2.3", "b@2.0.1"]);
    const berry = dir();
    writeFileSync(join(berry, "yarn.lock"), '__metadata:\n  version: 8\n\n"@scope/a@npm:^1.0.0":\n  version: 1.2.3\n  resolution: "@scope/a@npm:1.2.3"\n\n"b@npm:~2.0.0":\n  version: 2.0.1\n');
    expect(names(berry)).toEqual(["@scope/a@1.2.3", "b@2.0.1"]);
    expect(readNpmPackages(dir())).toEqual([]);

    const pkgs = Array.from({ length: 2300 }, (_, i) => ({ name: `p${i}`, version: "1.0.0", ecosystem: "npm" }));
    const batches: number[] = [];
    let details = 0;
    const fetcher = async (url: string, init?: { body?: string }) => {
      if (url.endsWith("/v1/querybatch")) {
        const q = JSON.parse(init!.body!).queries as { package: { name: string } }[];
        batches.push(q.length);
        // p0…p59 are each affected by their own advisory.
        return { ok: true, status: 200, json: async () => ({ results: q.map((x) => (Number(x.package.name.slice(1)) < 60 ? { vulns: [{ id: `GHSA-${x.package.name}` }] } : {})) }) };
      }
      details++;
      return { ok: true, status: 200, json: async () => ({ summary: "s", aliases: [], affected: [] }) };
    };
    const vulns = await checkVulnerabilities(pkgs, fetcher);
    expect(batches).toEqual([1000, 1000, 300]);
    expect(vulns).toHaveLength(60);
    expect(vulns.at(-1)).toMatchObject({ package: "p59", id: "GHSA-p59" }); // results stay aligned across batches
    expect(details).toBe(OSV_MAX_DETAILS);
    expect(vulns.filter((v) => v.partial)).toHaveLength(60 - OSV_MAX_DETAILS);
    expect(vulns[0]).toMatchObject({ summary: "s" });
    expect(vulns[0]!.partial).toBeUndefined();
  });
});

describe("review priority 3", () => {
  it("playbook inputs: frontmatter defaults are applied; unresolvable {{…}} references are validate warnings", async () => {
    const root = exampleRepo();
    writeFileSync(
      join(root, ".smart/playbooks/dflt.md"),
      "---\nid: dflt\ndescription: d\ninputs:\n  ticket: { required: true }\n  lang: { default: vi }\n  depth: { type: number, default: 2 }\n---\nNgôn ngữ {{inputs.lang}}, {{inputs.typo}}.\n\n" +
        "## first\n```yaml\nagent: analyst\nwhen: \"{{steps.second.summary}}\"\n```\nTicket {{inputs.ticket}} sâu {{inputs.depth}} {{env.HOME}}.\n\n## second\n```yaml\nagent: analyst\n```\nDựa trên {{steps.first.text}} và {{steps.ghost.x}}.\n",
    );
    const { runner } = runnerFor(root);
    expect(() => runner.start("dflt", {})).toThrow(/Thiếu input "ticket"/);
    expect(runner.start("dflt", { ticket: "T-1" }).inputs).toEqual({ ticket: "T-1", lang: "vi", depth: 2 });
    expect(runner.start("dflt", { ticket: "T-1", lang: "en" }).inputs).toMatchObject({ lang: "en" });

    const warn = new Registry(root, { userDir: null }).load().diagnostics.filter((d) => /sẽ luôn rỗng/.test(d.message));
    expect(warn.every((d) => d.severity === "warning" && d.path.endsWith("dflt.md"))).toBe(true);
    expect(warn.map((d) => d.message).sort()).toEqual([
      'bước "first": {{env.HOME}} sẽ luôn rỗng (chỉ hỗ trợ inputs.* và steps.*)',
      'bước "first": {{steps.second.summary}} sẽ luôn rỗng (không có bước nào trước đó mang id này)',
      'bước "second": {{steps.ghost.x}} sẽ luôn rỗng (không có bước nào trước đó mang id này)',
      "phần chung: {{inputs.typo}} sẽ luôn rỗng (input chưa khai báo)",
    ]);
    // The shipped example playbook is clean.
    expect(new Registry(exampleRepo(), { userDir: null }).load().diagnostics.filter((d) => /sẽ luôn rỗng/.test(d.message))).toEqual([]);
  });

  it("docs and sources survive dangling symlinks and symlink loops", () => {
    const root = exampleRepo();
    symlinkSync(join(root, "does-not-exist"), join(root, "docs/design/dangling.md"));
    symlinkSync(join(root, "docs"), join(root, "docs/design/loop"));
    symlinkSync(join(root, "docs/design/auth.md"), join(root, "docs/design/alias.md"));
    const rels = listDesignDocs(root, new Registry(root, { userDir: null }).load().config.design_docs?.types).map((d) => d.rel);
    expect(rels).toEqual(expect.arrayContaining(["docs/design/auth.md", "docs/design/alias.md", "docs/diagrams/login.mmd"]));
    expect(rels.filter((r) => r.includes("loop") || r.includes("dangling"))).toEqual([]);

    const kb = mkdtempSync(join(tmpdir(), "smart-pathsrc-"));
    writeFileSync(join(kb, "a.md"), "# A\nnội dung\n");
    symlinkSync(join(kb, "gone.md"), join(kb, "dangling.md"));
    symlinkSync(kb, join(kb, "self"));
    writeFileSync(join(root, ".smart/config.yaml"), `sources:\n  local:\n    type: path\n    trust: team\n    path: ${kb}\n`);
    const reg = new Registry(root, { userDir: null }).load();
    expect(reg.list("knowledge").filter((r) => r.source === "local").map((r) => r.id)).toEqual(["local/a"]);
  });

  it("antigravity in a shared directory: refuses a concurrent session, re-prepares on launch, cleans up on finish", () => {
    const root = exampleRepo();
    mkdirSync(join(root, ".agents"));
    writeFileSync(join(root, ".agents/mcp_config.json"), JSON.stringify({ mcpServers: { mine: { command: "x" } } }));
    const mgr = new SessionManager(root, { userDir: null, smart: SMART });
    const a = mgr.create({ agent: "analyst", cli: "antigravity", isolation: "none", prompt: "một" });
    const b = mgr.create({ agent: "analyst", cli: "antigravity", isolation: "none", prompt: "hai" });
    const mcp = () => JSON.parse(readFileSync(join(root, ".agents/mcp_config.json"), "utf8")).mcpServers;
    const sessionOf = () => mcp().smart.args[mcp().smart.args.indexOf("--session") + 1];

    mgr.terminalCommand(a); // a is now mid-turn in this directory
    expect(sessionOf()).toBe(a.id);
    expect(() => mgr.terminalCommand(b)).toThrow(new RegExp(`Session ${a.id} \\(antigravity\\) đang chạy trong cùng thư mục`));
    expect(sessionOf()).toBe(a.id); // b did not touch a's files
    // Creating a third one is refused up front and leaves no session record.
    const count = mgr.store.list().length;
    expect(() => mgr.create({ agent: "analyst", cli: "antigravity", isolation: "none", prompt: "ba" })).toThrow(/đang chạy trong cùng thư mục/);
    expect(mgr.store.list()).toHaveLength(count);
    expect(sessionOf()).toBe(a.id);

    mgr.notify(a.id, "idle");
    mgr.terminalCommand(b); // a's turn ended: b may launch, and the files now describe b
    expect(sessionOf()).toBe(b.id);
    expect(readFileSync(join(root, ".agents/rules/smart-ide.md"), "utf8")).toContain(`session ${b.id},`);

    mgr.finish(a.id, "merge"); // not the owner of the files any more: nothing removed
    expect(sessionOf()).toBe(b.id);
    mgr.finish(b.id, "merge");
    expect(mcp()).toEqual({ mine: { command: "x" } }); // the user's own entry stays
    expect(existsSync(join(root, ".agents/hooks.json"))).toBe(false);
    expect(existsSync(join(root, ".agents/rules/smart-ide.md"))).toBe(false);
    // Other CLIs pass everything on the command line and are not restricted.
    const c1 = mgr.create({ agent: "analyst", isolation: "none", prompt: "x" });
    const c2 = mgr.create({ agent: "analyst", isolation: "none", prompt: "y" });
    mgr.terminalCommand(c1);
    expect(() => mgr.terminalCommand(c2)).not.toThrow();
  });

  it("registry: unchanged files are served from the cache on reload; edits and their diagnostics are picked up", () => {
    const root = exampleRepo();
    const file = join(root, ".smart/knowledge/conventions/redis.md");
    const bad = join(root, ".smart/agents/broken.md");
    writeFileSync(bad, "---\nid: broken\n---\nthiếu description\n");
    const reg = new Registry(root, { userDir: null }).load();
    const before = reg.get("knowledge", "conventions/redis")!;
    const errors = () => reg.diagnostics.filter((d) => d.path === bad).map((d) => d.message);
    expect(errors()).toHaveLength(1);

    if (process.getuid?.() !== 0) {
      chmodSync(file, 0o000); // unreadable: a reload can only succeed without reading it
      try {
        reg.load();
        expect(reg.get("knowledge", "conventions/redis")).toEqual(before);
      } finally {
        chmodSync(file, 0o644);
      }
    }
    reg.load();
    expect(errors()).toHaveLength(1); // cached diagnostics are reported again, once

    // Callers that adjust a loaded resource never change the cached copy.
    reg.get("knowledge", "conventions/redis")!.tags.push("mutated");
    reg.load();
    expect(reg.get("knowledge", "conventions/redis")!.tags).toEqual(before.tags);

    writeFileSync(file, readFileSync(file, "utf8") + "\n## Mới\nNội dung vừa thêm.\n");
    writeFileSync(bad, "---\nid: broken\ndescription: đã sửa\n---\nok\n");
    reg.load();
    expect(reg.get("knowledge", "conventions/redis")!.body).toContain("Nội dung vừa thêm.");
    expect(errors()).toEqual([]);
    expect(reg.get("agent", "broken")).toBeDefined();
  });

  it("validate notes fields that are accepted but not used yet", () => {
    const root = exampleRepo();
    writeFileSync(join(root, ".smart/agents/extra.md"), "---\nid: extra\ndescription: d\ntools: [read_file]\ntemperature: 0.2\nmodel: { name: m, fallback: [n] }\n---\nx\n");
    writeFileSync(join(root, ".smart/config.yaml"), "embedding: { provider: local }\ndesign_docs: { as_source: design-docs }\ncli_adapters:\n  oc: { command: [oc, \"{prompt}\"], idle_pattern: \"^> $\" }\n");
    const infos = new Registry(root, { userDir: null }).load().diagnostics.filter((d) => /hiện chưa có tác dụng/.test(d.message));
    expect(infos.every((d) => d.severity === "info")).toBe(true);
    const of = (suffix: string) => infos.filter((d) => d.path.endsWith(suffix)).map((d) => d.message.split(":")[0]).sort();
    expect(of("agents/extra.md")).toEqual(["model.fallback", "temperature", "tools"]);
    expect(of("config.yaml")).toEqual(["cli_adapters.oc.idle_pattern", "design_docs.as_source", "embedding"]);
    expect(of("db-migration/SKILL.md")).toEqual(["requires_tools"]);
    expect(of("agents/coder.md")).toEqual([]); // nothing unused there
  });
});
