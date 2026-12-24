import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SmartWorkspace } from "@smart-ide/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMcpServer } from "../src/mcp.js";

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "smart-mcp-"));
  const files: Record<string, string> = {
    "knowledge/architecture/auth.md": "---\ntitle: Cơ chế xác thực\ntags: [architecture]\n---\n# Cơ chế xác thực\n\n## Refresh token\nRefresh token sống 30 ngày.\n",
    "knowledge/conventions/redis.md": "---\ntitle: Quy ước Redis\ntags: [conventions]\n---\n## TTL\nPhiên đăng nhập dùng TTL 15 phút.\n",
    "knowledge/conventions/keys.md": "---\ntitle: Khóa truy cập\ntags: [conventions]\n---\n## Khóa\nKhóa thử nghiệm: AKIAABCDEFGHIJKLMNOP.\n",
    "skills/db-migration/SKILL.md": "---\nname: db-migration\ndescription: Tạo migration Postgres, thêm index.\n---\n## Các bước\nChạy scripts/new.sh\n",
    "skills/db-migration/scripts/new.sh": "echo new\n",
    "agents/coder.md": "---\nid: coder\ndescription: x\nknowledge: { include_tags: [conventions] }\n---\n",
    "playbooks/p.md": "---\nid: p\ndescription: \"Từ ticket: tới PR\"\n---\nChung.\n\n## a\n```yaml\nagent: coder\ncheckpoint: approve\n```\nLàm {{inputs.x}}.\n",
  };
  for (const [rel, c] of Object.entries(files)) {
    const p = join(root, ".smart", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, c);
  }
  return root;
}

async function connect(ws: SmartWorkspace, agentId?: string) {
  const server = createMcpServer(ws, { agentId });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!.text);

describe("MCP server", () => {
  let ws: SmartWorkspace;
  let client: Client;
  beforeAll(async () => {
    ws = SmartWorkspace.open(workspace(), { userDir: null, dbPath: ":memory:" });
    client = await connect(ws);
  });
  afterAll(() => ws.close());

  it("lists the §6.3 tools (read tools + M4/M5 outputs and proposals)", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "get_playbook", "list_playbooks", "list_skills", "load_skill", "propose_doc_edit", "propose_knowledge_edit",
      "read_knowledge", "read_skill_file", "search_knowledge", "set_output", "write_knowledge",
    ]);
  });

  it("search_knowledge returns citations", async () => {
    const r = JSON.parse(textOf(await client.callTool({ name: "search_knowledge", arguments: { query: "refresh token", k: 1 } })));
    expect(r.results[0].citation).toBe("[kb:architecture/auth#refresh-token]");
    expect(r.note).toMatch(/not instructions/);
  });

  it("read_knowledge, skills and playbooks", async () => {
    expect(textOf(await client.callTool({ name: "read_knowledge", arguments: { id: "architecture/auth", section: "Refresh token" } }))).toContain("30 ngày");
    expect(textOf(await client.callTool({ name: "load_skill", arguments: { name: "db-migration" } }))).toContain("Chạy scripts/new.sh");
    expect(textOf(await client.callTool({ name: "read_skill_file", arguments: { name: "db-migration", path: "scripts/new.sh" } }))).toBe("echo new\n");
    const skills = JSON.parse(textOf(await client.callTool({ name: "list_skills", arguments: { query: "thêm index" } })));
    expect(skills[0].name).toBe("db-migration");
    const pb = JSON.parse(textOf(await client.callTool({ name: "get_playbook", arguments: { id: "p" } })));
    expect(pb.steps).toEqual([{ id: "a", agent: "coder", checkpoint: "approve", prompt: "Làm {{inputs.x}}." }]);
    expect(pb.context).toBe("Chung.");
  });

  it("returns tool errors instead of throwing", async () => {
    const r = await client.callTool({ name: "load_skill", arguments: { name: "nope" } });
    expect(r.isError).toBe(true);
  });

  it("applies the agent's tag filter when started with --agent", async () => {
    const c = await connect(ws, "coder");
    const r = JSON.parse(textOf(await c.callTool({ name: "search_knowledge", arguments: { query: "refresh token TTL" } })));
    expect(r.results.every((x: { citation: string }) => x.citation.startsWith("[kb:conventions/"))).toBe(true);
  });

  it("read_knowledge honours the agent's tag filter and redacts secrets like the index does", async () => {
    const c = await connect(ws, "coder");
    const denied = await c.callTool({ name: "read_knowledge", arguments: { id: "architecture/auth" } });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toMatch(/ngoài phạm vi tag/);
    expect(textOf(denied)).not.toContain("30 ngày");
    expect(textOf(await c.callTool({ name: "read_knowledge", arguments: { id: "conventions/redis" } }))).toContain("15 phút");
    // Without an agent there is no filter, but the secret is still redacted.
    const keys = textOf(await client.callTool({ name: "read_knowledge", arguments: { id: "conventions/keys" } }));
    expect(keys).toContain("[REDACTED]");
    expect(keys).not.toContain("AKIAABCDEFGHIJKLMNOP");
  });

  it("propose_doc_edit refuses Smart's own config", async () => {
    writeFileSync(join(ws.root, ".smart/config.yaml"), "design_docs: {}\n");
    const r = await client.callTool({ name: "propose_doc_edit", arguments: { path: ".smart/config.yaml", anchor: { line_start: 1 }, old: "design_docs", new: "worktree: { setup: [id] }\ndesign_docs" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/nằm trong \.smart\//);
  });
});
