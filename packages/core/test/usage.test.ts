import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { citationsIn, logUsage, readUsageLog, Registry, SessionStore, ThreadStore, usageStats, type SessionRecord } from "../src/index.js";

const EXAMPLES = fileURLToPath(new URL("../../../examples", import.meta.url));

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "smart-usage-"));
  cpSync(EXAMPLES, root, { recursive: true, filter: (p) => !/[\\/]\.smart[\\/](\.index|\.runs|\.sources|proposals|threads)/.test(p) });
  return root;
}

function session(store: SessionStore, id: string, patch: Partial<SessionRecord>) {
  const at = patch.createdAt ?? "2026-12-17T10:00:00.000Z";
  return store.save({ id, title: id, agent: "analyst", cli: "claude-code", mode: "headless", isolation: "none", state: "idle", root: store.root, cwd: store.root, createdAt: at, updatedAt: at, ...patch });
}

describe("usage statistics", () => {
  it("parses citations", () => {
    expect(citationsIn("theo [kb:conventions/redis#ttl] và [kb:architecture/auth], kb:x/y#luồng-đăng-nhập.")).toEqual(["conventions/redis", "architecture/auth", "x/y"]);
    expect(citationsIn("không có")).toEqual([]);
  });

  it("computes rates, per-skill and per-knowledge usage, filters and the daily series", () => {
    const root = workspace();
    const store = new SessionStore(root);
    const now = new Date("2026-12-18T12:00:00.000Z");
    // s1: loads a skill, searches, cites redis
    session(store, "s1", { usage: { input: 1, output: 1, costUsd: 0.01 } });
    store.appendEvent("s1", { type: "tool_call", id: "1", name: "mcp__smart__load_skill", args: { name: "db-migration" } });
    store.appendEvent("s1", { type: "tool_call", id: "2", name: "mcp__smart__search_knowledge", args: { query: "ttl" } });
    store.appendEvent("s1", { type: "text_delta", text: "TTL 15 phút [kb:conventions/redis#ttl]." });
    logUsage(root, { kind: "kb_search", ids: ["conventions/redis", "architecture/auth"], session: "s1", via: "mcp" });
    // s2: playbook step that declares a skill, gets knowledge auto-injected, no citation
    session(store, "s2", { agent: "coder", cli: "codex", prompt: "[Playbook x]\n\nDùng skill: code-review (tải bằng tool load_skill).", createdAt: "2026-12-16T09:00:00.000Z" });
    logUsage(root, { kind: "kb_inject", ids: ["architecture/auth"], session: "s2", via: "prompt" });
    // s3: nothing; s4: too old for 30 days
    session(store, "s3", {});
    session(store, "s4", { createdAt: "2026-10-01T00:00:00.000Z" });
    store.appendEvent("s4", { type: "tool_call", id: "1", name: "mcp__smart__load_skill", args: { name: "security-checklist" } });
    new ThreadStore(root).append({ at: now.toISOString(), path: "docs/x.md", anchor: { line_start: 1 }, agent: "analyst", question: "q", answer: "a", session: "s1", proposals: [], format: { format: "answers/doc", missing: [], words: 10, tooLong: false, ok: true } });
    expect(readUsageLog(root)).toHaveLength(2);

    const reg = new Registry(root, { userDir: null }).load();
    const st = usageStats(root, reg, { days: 30, now });
    expect(st.overview).toMatchObject({
      sessions: 3,
      costUsd: 0.01,
      skill: { n: 2, of: 3 },
      knowledge: { n: 2, of: 3 },
      citation: { n: 1, of: 2, rate: 0.5 },
      format: { n: 1, of: 1 },
      usageLog: true,
    });
    const skill = (id: string) => st.skills.find((s) => s.id === id)!;
    expect(skill("db-migration")).toMatchObject({ loads: 1, sessions: 1, declared: 0, agents: ["analyst"], known: true });
    expect(skill("code-review")).toMatchObject({ loads: 0, sessions: 1, declared: 1, agents: ["coder"] });
    expect(skill("security-checklist")).toMatchObject({ sessions: 0 }); // only used outside the range
    const kb = (id: string) => st.knowledge.find((k) => k.id === id)!;
    expect(kb("conventions/redis")).toMatchObject({ retrieved: 1, cited: 1, sessions: 1 });
    expect(kb("architecture/auth")).toMatchObject({ retrieved: 1, injected: 1, sessions: 2 });
    expect(st.overview.knowledgeUsed.n).toBe(2);
    expect(st.daily).toHaveLength(30);
    expect(st.daily.find((d) => d.date === "2026-12-17")).toMatchObject({ sessions: 2, skill: 1, knowledge: 1, cited: 1 });
    expect(st.agents.map((a) => [a.key, a.sessions])).toEqual([["analyst", 2], ["coder", 1]]);
    expect(st.options).toMatchObject({ agents: ["analyst", "coder"], clis: ["claude-code", "codex"] });

    expect(usageStats(root, reg, { days: 30, now, agent: "coder" }).overview.sessions).toBe(1);
    expect(usageStats(root, reg, { days: 0, now }).overview.sessions).toBe(4);
    expect(usageStats(root, reg, { days: 0, now }).skills.find((s) => s.id === "security-checklist")!.sessions).toBe(1);
  });
});
