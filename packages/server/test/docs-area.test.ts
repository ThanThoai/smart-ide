import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ProposalStore, ThreadStore } from "@smart-ide/core";
import { describe, expect, it } from "vitest";

const repo = join(fileURLToPath(import.meta.url), "../../../..");
const BIN = join(repo, "packages/server/dist/bin.js");
const run = promisify(execFile);
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

const SPEC = `openapi: 3.0.3
info: { title: Orders, version: 1.0.0 }
paths:
  /orders:
    get:
      operationId: listOrders
      parameters:
        - { name: limit, in: query, schema: { type: integer } }
      responses:
        "200": { description: OK }
`;

function setup() {
  const root = mkdtempSync(join(tmpdir(), "smart-docs-"));
  cpSync(join(repo, "examples"), root, { recursive: true, filter: (p) => !/[\\/]\.smart[\\/](\.index|\.runs|\.sources|proposals|threads)/.test(p) });
  mkdirSync(join(root, "docs/idp"), { recursive: true });
  writeFileSync(join(root, "docs/idp/orders.openapi.yaml"), SPEC);
  writeFileSync(join(root, ".gitignore"), ".smart/.runs/\n.smart/.index/\n.smart/proposals/\n.smart/threads/\n");
  const g = (...a: string[]) => execFileSync("git", a, { cwd: root, env: { ...process.env, ...GIT_ENV } });
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  const home = mkdtempSync(join(tmpdir(), "smart-home-"));
  const env = { ...process.env, ...GIT_ENV, HOME: home, SMART_HOME: join(home, ".smart") };
  const smart = async (...a: string[]) => {
    try {
      return (await run(process.execPath, [BIN, ...a, "--root", root], { env })).stdout;
    } catch (e) {
      throw Object.assign(new Error(`${(e as Error).message}\n${(e as { stderr?: string }).stderr ?? ""}${(e as { stdout?: string }).stdout ?? ""}`), e as object);
    }
  };
  const smartFail = async (...a: string[]) => {
    try {
      await smart(...a);
    } catch (e) {
      return (e as { stdout: string; stderr: string; code: number });
    }
    throw new Error("expected failure");
  };
  const smartWith = async (extra: Record<string, string>, ...a: string[]) => (await run(process.execPath, [BIN, ...a, "--root", root], { env: { ...env, ...extra } })).stdout;
  return { root, home, smart, smartFail, smartWith };
}

describe("smart CLI: docs area, templates, workflow builder", () => {
  it("templates in ~/.smart, docs and reports from templates", async () => {
    const { root, home, smart, smartFail } = setup();
    const list = JSON.parse(await smart("templates", "--json"));
    expect(list.find((t: { id: string }) => t.id === "reports/weekly")).toMatchObject({ scope: "builtin" });
    // edit = copy-on-write into the user scope
    const { path } = JSON.parse(await smart("template", "edit", "reports/weekly", "--json"));
    expect(path).toBe(join(home, ".smart", "templates", "reports", "weekly.md"));
    writeFileSync(path, "# {{title}} — bản của tôi\n");
    expect(await smart("template", "show", "reports/weekly")).toBe("# {{title}} — bản của tôi\n");
    await smart("template", "new", "reports/sprint", "--from", "reports/review");
    expect(readFileSync(join(home, ".smart/templates/reports/sprint.md"), "utf8")).toContain("## Phát hiện");
    expect((await smartFail("template", "new", "reports/sprint")).stderr).toMatch(/Đã có template/);

    const r = JSON.parse(await smart("report", "new", "weekly", "Tuần 51", "--json"));
    expect(readFileSync(join(root, r.rel), "utf8")).toBe("# Tuần 51 — bản của tôi\n");
    expect(await smart("docs")).toContain(r.rel);

    await smart("template", "delete", "reports/weekly");
    expect(existsSync(path)).toBe(false);
    expect((await smartFail("template", "delete", "reports/weekly")).stderr).toMatch(/chỉ xóa được bản đã sửa/);

    const d = JSON.parse(await smart("doc", "new", "adr", "Dùng Redis cho phiên", "--json"));
    expect(d.rel).toBe("docs/adr/0001-dung-redis-cho-phien.md");
  }, 60000);

  it("threads: counts in docs, resolve to doc via CLI, prompt for the terminal", async () => {
    const { root, smart } = setup();
    const t = new ThreadStore(root).append({ at: "2026-12-18T00:00:00Z", path: "docs/diagrams/login.mmd", anchor: { line_start: 8, line_end: 8, quote: "    A->>R: SET session:{id} userId EX 3600" }, agent: "architect", question: "TTL bao nhiêu?", answer: "Nên 15 phút theo quy ước Redis.", session: "s", proposals: [] });
    const docs = JSON.parse(await smart("docs", "--json"));
    expect(docs.find((x: { rel: string }) => x.rel === "docs/diagrams/login.mmd").threads).toEqual({ open: 1, resolved: 0 });
    expect(JSON.parse(await smart("doc", "thread", "prompt", t.id, "--json"))).toMatchObject({ agent: "architect", prompt: expect.stringContaining("TTL bao nhiêu?") });
    expect(await smart("doc", "thread", "resolve", t.id, "--to", "doc", "--text", "TTL phiên 15 phút")).toContain("Đã chốt");
    expect(readFileSync(join(root, "docs/diagrams/login.mmd"), "utf8")).toMatch(/EX 3600\n%% Chốt [\d-]+: TTL phiên 15 phút\n/);
  }, 60000);

  it("doc check against git HEAD, proposal warnings for IDP, related index", async () => {
    const { root, smart, smartFail } = setup();
    expect(JSON.parse(await smart("doc", "check", "--json"))).toEqual([{ path: "docs/idp/orders.openapi.yaml", kind: "openapi", issues: [], breaking: [], base: "HEAD" }]);
    writeFileSync(join(root, "docs/idp/orders.openapi.yaml"), SPEC.replace("{ name: limit, in: query, schema", "{ name: limit, in: query, required: true, schema").replace("      operationId: listOrders\n", ""));
    const out = await smart("doc", "check", "docs/idp/orders.openapi.yaml");
    expect(out).toContain('⚠ dòng 7: GET /orders: tham số query "limit" thành bắt buộc.');
    expect(out).toContain("GET /orders: nên có `operationId`.");
    writeFileSync(join(root, "docs/idp/orders.openapi.yaml"), "openapi: 3.0.3\npaths: {}\n");
    expect((await smartFail("doc", "check", "docs/idp/orders.openapi.yaml")).code).toBe(1);
    writeFileSync(join(root, "docs/idp/orders.openapi.yaml"), SPEC);

    const p = new ProposalStore(root).proposeDocEdit({ path: "docs/idp/orders.openapi.yaml", anchor: { line_start: 4 }, old: "  /orders:\n", new: "  /v2/orders:\n" });
    const shown = JSON.parse(await smart("proposal", "show", p.id, "--json"));
    expect(shown.warnings.map((w: { message: string }) => w.message)).toEqual(["Bỏ path /orders."]);

    writeFileSync(join(root, "docs/design/auth.md"), readFileSync(join(root, "docs/design/auth.md"), "utf8"));
    const rel = JSON.parse(await smart("related", "--json"));
    expect(rel.find((e: { kind: string }) => e.kind === "doc")).toMatchObject({ id: "docs/design/auth.md", globs: ["src/auth/**", "docs/diagrams/login.mmd"] });
  }, 60000);

  it("workflow builder: load a playbook model, validate, save a new playbook", async () => {
    const { root, smart, smartFail } = setup();
    const { model } = JSON.parse(await smart("playbook", "model", "feature-delivery"));
    expect(model.steps).toHaveLength(5);
    const mine = { ...model, id: "hotfix", description: "Sửa lỗi gấp", steps: [model.steps[0], { id: "fix", config: { agent: "coder", checkpoint: "approve" }, prompt: "Sửa theo {{steps.analyze.summary}}" }] };
    const bad = await smartFail("playbook", "save", "--data", JSON.stringify({ ...mine, steps: [{ id: "fix", config: { agent: "ghost" }, prompt: "" }] }));
    expect(JSON.parse(bad.stdout).errors).toEqual(['Bước 1 "fix": không có agent "ghost".']);
    const badFmt = await smartFail("playbook", "validate", "--data", JSON.stringify({ ...mine, steps: [{ id: "fix", config: { agent: "coder", format: "nope" }, prompt: "" }] }));
    expect(JSON.parse(badFmt.stdout).errors).toEqual(['Bước 1 "fix": không có mẫu trả lời "answers/nope".']);
    const saved = JSON.parse(await smart("playbook", "save", "--data", JSON.stringify(mine)));
    expect(saved.path).toBe(join(root, ".smart/playbooks/hotfix.md"));
    expect(readFileSync(saved.path, "utf8")).toContain("## fix\n```yaml\nagent: coder\ncheckpoint: approve\n```\nSửa theo {{steps.analyze.summary}}");
    expect(await smart("validate")).not.toMatch(/hotfix.*lỗi/);
    expect(JSON.parse(await smart("list", "--type", "playbook", "--json")).map((p: { id: string }) => p.id)).toContain("hotfix");
  }, 60000);

  it("answer formats: doc ask asks for one, repairs once, keeps the check on the thread", async () => {
    const { root, smart, smartWith } = setup();
    const ans = JSON.parse(await smart("templates", "--kind", "answers", "--json")).map((t: { id: string }) => t.id);
    expect(ans).toContain("answers/review");
    const fake = { SMART_CLI_CLAUDE_CODE: join(repo, "packages/core/test/fixtures/fake-answer.mjs") };
    const r = JSON.parse(await smartWith(fake, "doc", "ask", "docs/idp/orders.openapi.yaml", "--line", "5", "--agent", "analyst", "--format", "doc", "TTL?", "--json"));
    expect(r.format).toMatchObject({ format: "answers/doc", ok: true, repaired: true });
    expect(r.answer).toMatch(/^## Trả lời\nCó, TTL là 30 phút\./);
    const t = new ThreadStore(root).get(r.thread);
    expect(t.format).toMatchObject({ ok: true });
    // the spec format is picked for an IDP file when --format is not given
    const r2 = JSON.parse(await smartWith({ ...fake, FAKE_ANSWER: "good" }, "doc", "ask", "docs/idp/orders.openapi.yaml", "--line", "5", "--agent", "analyst", "q", "--json"));
    expect(r2.format).toMatchObject({ format: "answers/spec" });
    const none = JSON.parse(await smartWith({ ...fake, FAKE_ANSWER: "good" }, "doc", "ask", "docs/idp/orders.openapi.yaml", "--line", "5", "--agent", "analyst", "--format", "none", "q", "--json"));
    expect(none.format).toBeUndefined();

    writeFileSync(join(root, "a.md"), "## Kết luận\nĐạt.\n## Phát hiện\nKhông có.\n## Việc tiếp theo\n- merge");
    expect(await smart("template", "check", "answers/review", "--file", "a.md")).toMatch(/Đúng mẫu answers\/review/);
    writeFileSync(join(root, "b.md"), "Đạt.");
    await expect(smart("template", "check", "answers/review", "--file", "b.md")).rejects.toThrow(/thiếu Kết luận, Phát hiện, Việc tiếp theo/);
  });
});
