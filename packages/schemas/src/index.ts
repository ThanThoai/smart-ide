/**
 * Frontmatter and config schemas for `.smart/` resources (docs/design.md §4).
 * Objects are "loose": unknown keys are kept, so files written for newer
 * versions or for other tools (e.g. Agent Skills fields) still validate.
 */
import { z } from "zod";

export const Permission = z.enum(["allow", "ask", "deny"]);
export const SourceAccess = z.enum(["auto", "search", "none"]);

/** §7.1. `api` is accepted by the schema but not implemented in M3–M4 (§15.1). */
export const Runtime = z.looseObject({
  backend: z.enum(["cli", "api"]).default("cli"),
  cli: z.string().default("claude-code"),
  mode: z.enum(["terminal", "headless"]).default("terminal"),
  isolation: z.enum(["worktree", "none"]).optional(),
});

/** §4.2 */
export const AgentFrontmatter = z.looseObject({
  id: z.string().min(1),
  name: z.string().optional(),
  description: z.string().min(1),
  runtime: Runtime.optional(),
  model: z.looseObject({ name: z.string(), fallback: z.array(z.string()).optional() }).optional(),
  temperature: z.number().min(0).max(2).optional(),
  tools: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
  knowledge: z
    .looseObject({
      include_tags: z.array(z.string()).optional(),
      exclude_tags: z.array(z.string()).optional(),
      auto_inject: z
        .looseObject({
          enabled: z.boolean().default(true),
          max_tokens: z.number().int().positive().default(3000),
          k: z.number().int().positive().default(6),
        })
        .optional(),
    })
    .optional(),
  permissions: z.record(z.string(), Permission).optional(),
  /** §4.6: per source collection or group. */
  sources: z.record(z.string(), SourceAccess).optional(),
});

/** §4.3 — compatible with Agent Skills `SKILL.md`. */
export const SkillFrontmatter = z.looseObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "name chỉ gồm chữ thường, số và dấu gạch ngang"),
  description: z.string().min(1),
  tags: z.array(z.string()).optional(),
  requires_tools: z.array(z.string()).optional(),
});

/** §4.5 (+ §4.7 statuses for design docs). */
export const KnowledgeStatus = z.enum(["current", "draft", "deprecated", "review", "approved"]);
export const KnowledgeFrontmatter = z.looseObject({
  title: z.string().optional(),
  tags: z.array(z.string()).optional(),
  applies_to: z.array(z.string()).optional(),
  status: KnowledgeStatus.default("current"),
  owner: z.string().optional(),
  updated: z.union([z.string(), z.date()]).optional(),
  source: z.string().nullable().optional(),
});

/** §4.4 — playbook frontmatter holds metadata only. */
export const PlaybookInput = z.looseObject({
  type: z.enum(["string", "number", "boolean"]).default("string"),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  description: z.string().optional(),
});
export const PlaybookFrontmatter = z.looseObject({
  id: z.string().min(1),
  description: z.string().min(1),
  inputs: z.record(z.string(), PlaybookInput).optional(),
});

/** §4.4, §8 — the yaml block under each `## step` heading. */
export const PlaybookStepConfig = z.strictObject({
  agent: z.string().min(1),
  checkpoint: z.literal("approve").optional(),
  outputs: z.array(z.string()).optional(),
  skills: z.array(z.string()).optional(),
  when: z.string().optional(),
  retry: z.strictObject({ max: z.number().int().min(0) }).optional(),
  runtime: Runtime.partial().optional(),
});

/** §4.6 */
export const GitRepo = z.looseObject({
  url: z.string().min(1),
  ref: z.string().optional(),
  paths: z.array(z.string()).optional(),
});

export const SourceCollection = z.looseObject({
  group: z.string().optional(),
  type: z.enum(["git", "mcp", "path"]),
  trust: z.enum(["external", "team", "workspace"]),
  sync: z.enum(["manual", "on_open", "hourly", "daily", "weekly"]).optional(),
  default_tags: z.array(z.string()).optional(),
  license: z.string().optional(),
  send: z.array(z.string()).optional(),
  /** type git: several repos, or a single `url` (+ `ref`, `paths`). */
  repos: z.array(GitRepo).optional(),
  url: z.string().optional(),
  ref: z.string().optional(),
  /** Globs of Markdown files to index (git and path sources). Default: all `*.md`. */
  paths: z.array(z.string()).optional(),
  /** type path: local directory. */
  path: z.string().optional(),
  /** type mcp: built-in connector (`osv`) or an external MCP server name. */
  server: z.string().optional(),
  /** type mcp: sources that send data out are off until enabled (§4.6). */
  enabled: z.boolean().optional(),
});

/** §7.4 custom CLI adapter. Tokens in commands: {prompt} {system} {mcp_config} {native_id} {cwd}. */
export const CliAdapterConfig = z.looseObject({
  command: z.array(z.string()).min(1),
  terminal_command: z.array(z.string()).optional(),
  resume: z.array(z.string()).nullable().optional(),
  prompt_via: z.enum(["arg", "stdin"]).default("arg"),
  output: z.enum(["text", "jsonl"]).default("text"),
  system_prompt: z.enum(["token", "prepend"]).default("prepend"),
  mcp: z.looseObject({ via: z.enum(["file", "none"]), path: z.string().optional() }).optional(),
  idle_pattern: z.string().optional(),
});

/** §4.7 design docs. */
export const DesignDocType = z.looseObject({
  match: z.union([z.string(), z.array(z.string())]),
  template: z.string().optional(),
});

/** `.smart/config.yaml` (§4.1, §4.6, §4.7, §5, §7.4, §7.5). */
export const SmartConfig = z.looseObject({
  team_sources: z.array(z.string()).optional(),
  sources: z.record(z.string(), SourceCollection).optional(),
  embedding: z.looseObject({ provider: z.string(), model: z.string().optional() }).optional(),
  retrieval: z
    .looseObject({ k: z.number().int().positive().optional(), rrf_k: z.number().positive().optional() })
    .optional(),
  design_docs: z
    .looseObject({
      types: z.record(z.string(), DesignDocType).optional(),
      as_source: z.string().optional(),
      threads: z.looseObject({ commit: z.boolean().optional() }).optional(),
    })
    .optional(),
  cli_adapters: z.record(z.string(), CliAdapterConfig).optional(),
  worktree: z.looseObject({ setup: z.array(z.string()).optional() }).optional(),
  session: z
    .looseObject({
      on_done: z.enum(["ask", "pr", "merge"]).optional(),
      /** §12: when `allow` is set, agent CLIs only get a base set of variables plus these names (`*` wildcard). */
      env: z.looseObject({ allow: z.array(z.string()).optional() }).optional(),
    })
    .optional(),
});

export type AgentFrontmatter = z.infer<typeof AgentFrontmatter>;
export type SkillFrontmatter = z.infer<typeof SkillFrontmatter>;
export type KnowledgeFrontmatter = z.infer<typeof KnowledgeFrontmatter>;
export type PlaybookFrontmatter = z.infer<typeof PlaybookFrontmatter>;
export type PlaybookStepConfig = z.infer<typeof PlaybookStepConfig>;
export type SmartConfig = z.infer<typeof SmartConfig>;
export type SourceCollection = z.infer<typeof SourceCollection>;
export type CliAdapterConfig = z.infer<typeof CliAdapterConfig>;
export type DesignDocType = z.infer<typeof DesignDocType>;

export const schemas = {
  agent: AgentFrontmatter,
  skill: SkillFrontmatter,
  knowledge: KnowledgeFrontmatter,
  playbook: PlaybookFrontmatter,
  "playbook-step": PlaybookStepConfig,
  config: SmartConfig,
} as const;

export { z };
