/**
 * §7.4 custom CLI adapters declared in `.smart/config.yaml`:
 *
 *   cli_adapters:
 *     opencode:
 *       command: ["opencode", "run", "{prompt}"]      # headless
 *       terminal_command: ["opencode"]                 # optional
 *       resume: ["opencode", "--session", "{native_id}"]
 *       prompt_via: arg | stdin
 *       output: text | jsonl
 *       system_prompt: prepend | token                 # token: use {system} in a command
 *       mcp: { via: file, path: "opencode.json" }      # standard {"mcpServers": {...}}; {mcp_config} = its path
 *       idle_pattern: "^> $"
 *
 * Tokens: {prompt} {system} {mcp_config} {native_id} {cwd}. With `prompt_via: stdin` the
 * prompt is written to the process stdin (LaunchCommand.stdin).
 */
import { writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { CliAdapterConfig } from "@smart-ide/schemas";
import type { SessionEvent } from "../runtime.js";
import { claudeStreamParser, cliEnv, codexJsonParser, mcpServer, systemPrompt, type AdapterContext, type CliAdapter, type LaunchCommand } from "./adapters.js";

export function customAdapter(id: string, cfg: CliAdapterConfig): CliAdapter {
  const mcpFile = (ctx: AdapterContext) => {
    const p = cfg.mcp?.path ?? "mcp.json";
    return isAbsolute(p) ? p : join(ctx.runDir, p);
  };
  const expand = (argv: string[], ctx: AdapterContext, prompt: string | undefined): string[] => {
    const vals: Record<string, string> = {
      prompt: prompt ?? "",
      system: systemPrompt(ctx),
      mcp_config: cfg.mcp?.via === "file" ? mcpFile(ctx) : "",
      native_id: ctx.session.nativeId ?? "",
      cwd: ctx.session.cwd,
    };
    return argv
      .filter((a) => !(a === "{prompt}" && (cfg.prompt_via === "stdin" || !prompt)))
      .map((a) => a.replace(/\{(prompt|system|mcp_config|native_id|cwd)\}/g, (_, k: string) => vals[k]!));
  };
  const fullPrompt = (ctx: AdapterContext, prompt: string | undefined) =>
    prompt && cfg.system_prompt !== "token" ? `${systemPrompt(ctx)}\n\n---\n\n${prompt}` : prompt;
  const launch = (argv: string[], ctx: AdapterContext, prompt: string | undefined): LaunchCommand => {
    const p = fullPrompt(ctx, prompt);
    const [file, ...args] = expand(argv, ctx, p);
    const env = cliEnv(ctx.session, ctx.envAllow);
    const override = process.env[`SMART_CLI_${id.toUpperCase().replace(/-/g, "_")}`];
    return { file: override ?? file!, args, cwd: ctx.session.cwd, env, ...(cfg.prompt_via === "stdin" && p ? { stdin: p } : {}) };
  };
  return {
    id,
    command: cfg.command[0]!,
    enforces: [],
    injectFirstPrompt: true,
    // The `resume` command of a custom CLI takes no prompt token.
    promptOnResume: false,
    capabilities: {
      terminal: true,
      headless: true,
      systemPrompt: true,
      mcp: cfg.mcp?.via === "file",
      promptHook: false,
      toolApproval: false,
      toolAllowlist: false,
      resume: !!cfg.resume,
      usage: cfg.output === "jsonl",
    },
    prepare(ctx) {
      if (cfg.mcp?.via === "file") {
        const server = mcpServer(ctx);
        writeFileSync(mcpFile(ctx), JSON.stringify({ mcpServers: { smart: server } }, null, 2));
      }
    },
    terminal(ctx, prompt) {
      const base = ctx.session.started && cfg.resume ? cfg.resume : (cfg.terminal_command ?? cfg.command);
      return launch(base, ctx, ctx.session.started ? undefined : prompt);
    },
    headless(ctx, prompt) {
      const base = ctx.session.started && cfg.resume ? [...cfg.resume, ...(cfg.command.includes("{prompt}") ? ["{prompt}"] : [])] : cfg.command;
      return launch(base, ctx, prompt);
    },
    parser: () => (cfg.output === "jsonl" ? jsonlParser() : textParser()),
  };
}

function textParser(): (line: string) => SessionEvent[] {
  return (line) => [{ type: "text_delta", text: line }];
}

/** JSONL of unknown shape: try the Claude and Codex event formats, else pass the line through. */
function jsonlParser(): (line: string) => SessionEvent[] {
  const claude = claudeStreamParser();
  const codex = codexJsonParser();
  return (line) => {
    const a = claude(line);
    if (a.length && a.some((e) => e.type !== "raw")) return a;
    const b = codex(line);
    if (b.length && b.some((e) => e.type !== "raw")) return b;
    return line.trim() ? [{ type: "raw", stream: "stdout", data: line }] : [];
  };
}
