/**
 * §7.4 Antigravity CLI (`agy`) adapter, from the official docs (antigravity.google/docs/cli/*,
 * read 2026-12-17). Not run against a real `agy` yet: the binary is not installed here.
 *
 * - headless: `agy -p <prompt> --output-format stream-json` (events init / step_update / result)
 * - resume:   `--conversation <id>`; the id comes from `conversation_id`
 * - MCP, hooks and extra instructions have no per-invocation flag, only workspace files under
 *   `<cwd>/.agents/` (mcp_config.json, hooks.json, rules/*.md). The adapter merges its entries
 *   into those files and lists the files it created in git's info/exclude so they never show
 *   up in the session diff.
 * - no prompt hook is documented that can add context, so the first prompt carries the
 *   auto-inject block (like Codex).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEvent } from "../runtime.js";
import { cliEnv, exe, mcpServer, systemPrompt, type AdapterContext, type CliAdapter } from "./adapters.js";
import { tryGit } from "./git.js";

const RULES = ".agents/rules/smart-ide.md";
const MCP = ".agents/mcp_config.json";
const HOOKS = ".agents/hooks.json";

function readJson(p: string): Record<string, any> {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

/** Keep generated files out of `git status` without touching the tracked .gitignore. */
function exclude(cwd: string, rel: string) {
  const p = tryGit(cwd, ["rev-parse", "--git-path", "info/exclude"]);
  if (!p) return;
  const file = p.startsWith("/") ? p : join(cwd, p);
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (!cur.split("\n").includes(rel)) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}${rel}\n`);
  }
}

function writeMerged(cwd: string, rel: string, merge: (cur: Record<string, any>) => Record<string, any>) {
  const p = join(cwd, rel);
  const existed = existsSync(p);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(merge(readJson(p)), null, 2) + "\n");
  if (!existed) exclude(cwd, rel);
}

const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export const antigravity: CliAdapter = {
  id: "antigravity",
  command: "agy",
  enforces: [],
  injectFirstPrompt: true,
  promptOnResume: true,
  writesIntoCwd: true,
  cleanup(ctx) {
    const cwd = ctx.session.cwd;
    const id = ctx.session.id;
    // Only entries that still belong to this session: a later session may have replaced them.
    const drop = (rel: string, remove: (cur: Record<string, any>) => boolean) => {
      const p = join(cwd, rel);
      if (!existsSync(p)) return;
      const cur = readJson(p);
      if (!remove(cur)) return;
      const empty = Object.keys(cur).every((k) => cur[k] && typeof cur[k] === "object" && !Object.keys(cur[k]).length);
      if (empty) rmSync(p, { force: true });
      else writeFileSync(p, JSON.stringify(cur, null, 2) + "\n");
    };
    drop(MCP, (cur) => {
      if (!(cur.mcpServers?.smart?.args as string[] | undefined)?.includes(id)) return false;
      delete cur.mcpServers.smart;
      return true;
    });
    drop(HOOKS, (cur) => {
      if (!JSON.stringify(cur["smart-ide"] ?? "").includes(id)) return false;
      delete cur["smart-ide"];
      return true;
    });
    const rules = join(cwd, RULES);
    if (existsSync(rules) && readFileSync(rules, "utf8").includes(`session ${id},`)) rmSync(rules, { force: true });
  },
  capabilities: {
    terminal: true,
    headless: true,
    systemPrompt: true, // via .agents/rules/smart-ide.md
    mcp: true, // via .agents/mcp_config.json
    promptHook: false,
    toolApproval: false,
    toolAllowlist: false,
    resume: true,
    usage: true,
  },
  prepare(ctx) {
    const cwd = ctx.session.cwd;
    const server = mcpServer(ctx);
    writeMerged(cwd, MCP, (cur) => ({ ...cur, mcpServers: { ...(cur.mcpServers ?? {}), smart: { command: server.command, args: server.args } } }));
    const notify = [...ctx.smart, "notify", "--root", ctx.session.root, "--session", ctx.session.id, "--state", "idle"].map(shq).join(" ");
    writeMerged(cwd, HOOKS, (cur) => ({ ...cur, "smart-ide": { Stop: [{ hooks: [{ type: "command", command: notify, timeout: 10 }] }] } }));
    const rules = join(cwd, RULES);
    const existed = existsSync(rules);
    mkdirSync(dirname(rules), { recursive: true });
    writeFileSync(rules, systemPrompt(ctx) + "\n");
    if (!existed) exclude(cwd, RULES);
  },
  terminal(ctx, prompt) {
    const s = ctx.session;
    const a: string[] = [];
    if (s.started && s.nativeId) a.push("--conversation", s.nativeId);
    a.push(...common(ctx));
    if (prompt) a.push(prompt);
    return { file: exe(this), args: a, cwd: s.cwd, env: cliEnv(s, ctx.envAllow) };
  },
  headless(ctx, prompt) {
    const s = ctx.session;
    const a = ["-p", prompt, "--output-format", "stream-json"];
    if (s.started && s.nativeId) a.push("--conversation", s.nativeId);
    a.push(...common(ctx));
    return { file: exe(this), args: a, cwd: s.cwd, env: cliEnv(s, ctx.envAllow) };
  },
  parser: antigravityStreamParser,
};

function common(ctx: AdapterContext): string[] {
  const a: string[] = [];
  if (ctx.agent.permissions?.edit_file === "allow") a.push("--mode", "accept-edits");
  const model = ctx.session.model ?? ctx.agent.model?.name;
  if (model) a.push("--model", model);
  return a;
}

/** `--output-format stream-json`: NDJSON `init`, `step_update`, `result`. */
export function antigravityStreamParser(): (line: string) => SessionEvent[] {
  let sentId = false;
  let streamedText = false;
  return (line) => {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return line.trim() ? [{ type: "raw", stream: "stdout", data: line }] : [];
    }
    const out: SessionEvent[] = [];
    const type = m.type ?? m.event;
    const id = m.conversation_id ?? m.payload?.conversation_id;
    if (id && !sentId) {
      sentId = true;
      out.push({ type: "backend_session", nativeId: id }, { type: "status", state: "running" });
    }
    if (type === "step_update") {
      const p = m.payload ?? m;
      if (p.text_delta) {
        streamedText = true;
        out.push({ type: "text_delta", text: p.text_delta });
      }
      if (p.tool_info && p.state !== "DONE") {
        const t = p.tool_info;
        out.push({ type: "tool_call", id: String(t.id ?? p.step_id ?? ""), name: String(t.name ?? t.tool_name ?? p.step_type ?? "tool"), args: t.args ?? t.input ?? {} });
      }
    } else if (type === "result") {
      const u = m.usage ?? {};
      out.push({ type: "usage", input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cached: u.cache_read_tokens });
      const ok = !m.status || m.status === "SUCCESS";
      if (!ok) out.push({ type: "error", message: String(m.error ?? m.status) });
      if (m.response && !streamedText) out.push({ type: "text_delta", text: String(m.response) });
      out.push({ type: "done", stopReason: ok ? "end" : "error" });
    }
    return out;
  };
}
