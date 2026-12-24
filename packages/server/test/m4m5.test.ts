import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ProposalStore, SessionStore, SmartWorkspace } from "@smart-ide/core";
import { beforeAll, describe, expect, it } from "vitest";
import { createMcpServer } from "../src/mcp.js";

const repo = join(fileURLToPath(import.meta.url), "../../../..");
const BIN = join(repo, "packages/server/dist/bin.js");
const run = promisify(execFile);
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

function exampleRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "smart-srv-"));
  cpSync(join(repo, "examples"), root, { recursive: true, filter: (p) => !/[\\/]\.smart[\\/](\.index|\.runs|\.sources|proposals|threads)/.test(p) });
  writeFileSync(join(root, ".gitignore"), ".smart/.runs/\n.smart/.index/\n.smart/proposals/\n.smart/threads/\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: root, env: { ...process.env, ...GIT_ENV } });
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  return root;
}

const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

async function connect(ws: SmartWorkspace, opts: Parameters<typeof createMcpServer>[1]) {
  const server = createMcpServer(ws, opts);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("MCP tools for M4/M5", () => {
  let root: string;
  beforeAll(() => {
    root = exampleRepo();
  });

  it("set_output, propose_doc_edit, propose_knowledge_edit, write_knowledge (tagged with the session)", async () => {
    const ws = SmartWorkspace.open(root, { userDir: null });
    const client = await connect(ws, { agentId: "architect", sessionId: "sess-1" });
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["set_output", "propose_doc_edit", "propose_knowledge_edit", "write_knowledge"]));
    expect(tools).not.toContain("check_vulnerabilities"); // vuln-db is off until enabled

    await client.callTool({ name: "set_output", arguments: { key: "summary", value: "phân trang bằng cursor" } });
    expect(new SessionStore(root).outputs("sess-1")).toEqual({ summary: "phân trang bằng cursor" });

    const bad = await client.callTool({ name: "propose_doc_edit", arguments: { path: "docs/diagrams/login.mmd", anchor: { line_start: 8 }, old: "EX 99", new: "EX 900" } });
    expect(isError(bad)).toBe(true);
    const ok = await client.callTool({
      name: "propose_doc_edit",
      arguments: { path: "docs/diagrams/login.mmd", anchor: { line_start: 8, line_end: 8 }, old: "EX 3600", new: "EX 900", rationale: "[kb:conventions/redis#ttl]" },
    });
    const id = JSON.parse(textOf(ok)).proposal as string;
    const p = new ProposalStore(root).get(id);
    expect(p).toMatchObject({ kind: "doc", session: "sess-1", agent: "architect", state: "open" });
    expect(readFileSync(join(root, "docs/diagrams/login.mmd"), "utf8")).toContain("EX 3600"); // not written yet

    const redis = readFileSync(join(root, ".smart/knowledge/conventions/redis.md"), "utf8");
    const k = await client.callTool({ name: "propose_knowledge_edit", arguments: { id: "conventions/redis", content: redis + "\n## Cache sản phẩm\nTTL 10 phút.\n" } });
    expect(isError(k)).toBe(false);
    const w = await client.callTool({ name: "write_knowledge", arguments: { path: "decisions/pagination", content: "# Phân trang\nDùng cursor.\n", tags: ["decision"] } });
    const wp = new ProposalStore(root).get(JSON.parse(textOf(w)).proposal);
    expect(wp).toMatchObject({ kind: "knowledge", knowledgeId: "decisions/pagination", before: null });
    expect((wp as { after: string }).after).toMatch(/^---\ntags: \[decision\]\n---\n# Phân trang/);
    expect(isError(await client.callTool({ name: "write_knowledge", arguments: { path: "conventions/redis", content: "x" } }))).toBe(true);
    await client.close();
    ws.close();
  });

  it("check_vulnerabilities appears only when the osv source is enabled", async () => {
    const r = exampleRepo();
    writeFileSync(join(r, ".smart/config.yaml"), readFileSync(join(r, ".smart/config.yaml"), "utf8").replace("    server: osv\n", "    server: osv\n    enabled: true\n"));
    writeFileSync(join(r, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/lodash": { version: "4.17.20" } } }));
    const ws = SmartWorkspace.open(r, { userDir: null });
    const sent: string[] = [];
    const fetcher = async (url: string, init?: { body?: string }) => {
      sent.push(init?.body ?? url);
      return url.endsWith("querybatch")
        ? { ok: true, status: 200, json: async () => ({ results: [{ vulns: [{ id: "GHSA-x" }] }] }) }
        : { ok: true, status: 200, json: async () => ({ aliases: ["CVE-1"], affected: [] }) };
    };
    const client = await connect(ws, { fetcher });
    const res = JSON.parse(textOf(await client.callTool({ name: "check_vulnerabilities", arguments: {} })));
    expect(res).toMatchObject({ source: "vuln-db", checked: 1, vulnerabilities: [{ package: "lodash", id: "GHSA-x" }] });
    expect(JSON.parse(sent[0]!)).toEqual({ queries: [{ package: { name: "lodash", ecosystem: "npm" }, version: "4.17.20" }] });
    await client.close();
    ws.close();
  });
});

describe("smart CLI for M4/M5", () => {
  it("playbook run → approve → reject → done, docs, proposals, sources", async () => {
    const root = exampleRepo();
    const home = mkdtempSync(join(tmpdir(), "smh2-"));
    const env = {
      ...process.env,
      ...GIT_ENV,
      SMART_HOME: home,
      SMART_CLI_CLAUDE_CODE: join(repo, "packages/core/test/fixtures/fake-cli.mjs"),
      SMART_CLI_CODEX: join(repo, "packages/core/test/fixtures/fake-codex.mjs"),
    };
    const smart = async (...a: string[]) => (await run(process.execPath, [BIN, ...a, "--root", root, "--no-user"], { env })).stdout;

    const started = JSON.parse((await smart("playbook", "run", "feature-delivery", "--input", "ticket=Phân trang orders", "--json")).trim().split("\n").at(-1)!);
    expect(started.state).toBe("awaiting_approval");
    expect(await smart("playbook", "show", started.id)).toContain("Bước \"design\" chờ duyệt");
    const afterDesign = JSON.parse((await smart("playbook", "approve", started.id, "--set", "approach=cursor", "--json")).trim().split("\n").at(-1)!);
    expect(afterDesign.steps.map((s: { state: string }) => s.state)).toEqual(["done", "done", "done", "done", "awaiting_approval"]);
    const done = JSON.parse((await smart("playbook", "reject", started.id, "--note", "thiếu test", "--json")).trim().split("\n").at(-1)!);
    expect(done.state).toBe("done");
    expect(done.steps[4]).toMatchObject({ approved: false, note: "thiếu test" });
    expect(await smart("playbook", "runs")).toContain(started.id);

    expect(await smart("docs")).toContain("docs/diagrams/login.mmd");
    expect(await smart("doc", "messages", "docs/diagrams/login.mmd")).toContain("dòng 8: A ->> R: SET session:{id} userId EX 3600");

    const store = new ProposalStore(root);
    const p = store.proposeDocEdit({ path: "docs/diagrams/login.mmd", anchor: { line_start: 8 }, old: "EX 3600", new: "EX 900" });
    expect(await smart("proposals")).toContain(p.id);
    expect(await smart("proposal", "show", p.id)).toContain("+     A->>R: SET session:{id} userId EX 900");
    expect(await smart("proposal", "accept", p.id)).toContain("đã ghi vào docs/diagrams/login.mmd");
    expect(readFileSync(join(root, "docs/diagrams/login.mmd"), "utf8")).toContain("EX 900");

    const sources = JSON.parse(await smart("sources", "--json"));
    expect(sources.find((s: { name: string }) => s.name === "owasp")).toMatchObject({ type: "git", trust: "external", documents: 0 });
    expect(sources.find((s: { name: string }) => s.name === "vuln-db")).toMatchObject({ type: "mcp", enabled: false });
  }, 60000);

  it("rejects malformed numbers, unknown flags and missing ids instead of guessing", async () => {
    const root = exampleRepo();
    const env = { ...process.env, ...GIT_ENV, SMART_HOME: mkdtempSync(join(tmpdir(), "smh3-")) };
    const fail = async (...a: string[]) => {
      try {
        await run(process.execPath, [BIN, ...a, "--root", root, "--no-user"], { env });
      } catch (e) {
        return e as { code: number; stderr: string };
      }
      throw new Error(`expected a failure: smart ${a.join(" ")}`);
    };
    // `0,9` used to parse as NaN and switch the CI gate off.
    expect(await fail("eval", "--min-recall", "0,9")).toMatchObject({ code: 2, stderr: expect.stringContaining('--min-recall: "0,9"') });
    expect(await fail("eval", "--min-mrr", "80")).toMatchObject({ code: 2 });
    expect(await fail("search", "-k", "abc", "redis")).toMatchObject({ code: 2, stderr: expect.stringContaining('-k: "abc"') });
    expect(await fail("search", "-k", "0", "redis")).toMatchObject({ code: 2 });
    const unknown = await fail("search", "--nope", "redis");
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).not.toMatch(/\n\s+at /); // a message, not a stack trace
    expect(await fail("doc", "ask", "docs/diagrams/login.mmd", "--agent", "architect", "--line", "x", "hỏi")).toMatchObject({ code: 1, stderr: expect.stringContaining("--line") });

    const help = (await run(process.execPath, [BIN, "--help"], { env })).stdout;
    expect(help).toContain("--cli claude-code|codex|antigravity|<cli_adapters>");
    expect(help.split("\n")[0]).not.toMatch(/M\d/); // no stale milestone in the banner

    // One run waiting for approval: an id-less approve must not pick it.
    const started = JSON.parse((await run(process.execPath, [BIN, "playbook", "run", "feature-delivery", "--input", "ticket=T", "--json", "--root", root, "--no-user"], { env: { ...env, SMART_CLI_CLAUDE_CODE: join(repo, "packages/core/test/fixtures/fake-cli.mjs") } })).stdout.trim().split("\n").at(-1)!);
    expect(started.state).toBe("awaiting_approval");
    for (const sub of ["approve", "reject", "resume", "show"]) expect(await fail("playbook", sub)).toMatchObject({ code: 1, stderr: expect.stringContaining("Thiếu <run>") });
    const still = JSON.parse((await run(process.execPath, [BIN, "playbook", "show", started.id, "--json", "--root", root, "--no-user"], { env })).stdout);
    expect(still.state).toBe("awaiting_approval");
    // Valid values still work.
    expect((await run(process.execPath, [BIN, "eval", "--min-recall", "0.9", "--min-mrr", "0.8", "-k", "5", "--root", root, "--no-user"], { env })).stdout).toContain("recall@5");
  }, 60000);
});
