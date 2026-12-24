import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  antigravity,
  antigravityStreamParser,
  applyDocEdit,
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
