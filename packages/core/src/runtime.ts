/**
 * §7.1 execution backend contract. Only the `cli` backend is planned for M3–M4;
 * `api` keeps this interface but has no implementation (§15.1).
 */
import type { AgentFrontmatter } from "@smart-ide/schemas";

export type ChatEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "usage"; input: number; output: number; cached?: number; costUsd?: number }
  | { type: "done"; stopReason: "end" | "tool_use" | "max_tokens" | "error" };

export type SessionEvent =
  | ChatEvent
  | { type: "approval_request"; id: string; tool: string; args: unknown }
  | { type: "files_changed"; paths: string[] }
  | { type: "status"; state: "running" | "blocked" | "idle" }
  | { type: "backend_session"; nativeId: string }
  | { type: "raw"; stream: "stdout" | "stderr"; data: string }
  | { type: "error"; message: string };

export interface ContextBlock {
  kind: "knowledge" | "skills" | "playbooks";
  text: string;
}

export interface UserMessage {
  text: string;
}

export interface SessionSpec {
  agent: AgentFrontmatter & { body: string };
  cwd: string;
  prompt: string;
  injected: ContextBlock[];
  mcp: { url: string; token: string };
}

export interface BackendCapabilities {
  terminal: boolean;
  headless: boolean;
  systemPrompt: boolean;
  mcp: boolean;
  promptHook: boolean;
  toolApproval: boolean;
  toolAllowlist: boolean;
  resume: boolean;
  usage: boolean;
}

export interface ExecutionBackend {
  /** "cli:claude-code" | "cli:codex" | "cli:antigravity" | "cli:<custom>" | "api" */
  id: string;
  capabilities(): BackendCapabilities;
  start(spec: SessionSpec, signal: AbortSignal): AsyncIterable<SessionEvent>;
  send(sessionId: string, message: UserMessage): Promise<void>;
  resume?(sessionId: string): AsyncIterable<SessionEvent>;
  stop(sessionId: string): Promise<void>;
}
