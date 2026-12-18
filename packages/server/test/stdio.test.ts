import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

const repo = join(fileURLToPath(import.meta.url), "../../../..");

describe("smartd mcp over stdio (as Claude Code launches it)", () => {
  it("serves the example workspace", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(repo, "packages/server/dist/bin.js"), "mcp", "--root", join(repo, "examples"), "--no-user", "--agent", "reviewer"],
    });
    const client = new Client({ name: "stdio-test", version: "0" });
    await client.connect(transport);
    try {
      const r = await client.callTool({ name: "search_knowledge", arguments: { query: "refresh token sống bao lâu", k: 2 } });
      const body = JSON.parse((r.content as { text: string }[])[0]!.text);
      expect(body.results[0].citation).toBe("[kb:architecture/auth#refresh-token]");
    } finally {
      await client.close();
    }
  }, 20000);
});
