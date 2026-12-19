# Smart IDE — System architecture (as built)

This page describes the system as it runs today (December 2026). The original design and its rationale are in
[design.md](design.md); setup on a new machine is in [deployment.md](deployment.md); the feature guide is in
[features.md](features.md).

## 1. Two repositories

| Repo | What it is | Branch |
|---|---|---|
| `smart_ide` (this one) | pnpm monorepo: schemas, core library, `smart` / `smartd` server, legacy VS Code extension, example workspace | `develop` |
| `smart-ide-editor` | Fork of `microsoft/vscode` (Code-OSS) on stable tag `1.151.0` (`scripts/smart/UPSTREAM`), with the native Smart UI | `smart/main` |

The editor does not contain any Smart logic beyond UI. It bundles a build of `smartd` from this monorepo
(`scripts/smart/bundle-smartd.sh`) and calls it as a subprocess.

```
┌─────────────────────── Smart IDE.app (smart-ide-editor) ───────────────────────┐
│ Renderer (workbench)                                                            │
│   src/vs/workbench/contrib/smart/browser/                                       │
│     smart.contribution.ts   areas, views, commands, settings                    │
│     smartViews.ts           Work / Docs / Sources trees, Templates view          │
│     smartTerminal.ts        session terminals (custom PTY ← smartd socket)       │
│     smartDocs.ts            Docs webview: Mermaid/PlantUML/Archify, threads      │
│     smartDocsArea.ts        docs commands, templates, dashboard command          │
│     smartWorkflowBuilder.ts visual playbook editor                               │
│     smartArchify.ts         native renderer for Archify sequence/workflow IR    │
│     smartDashboard.ts       usage dashboard webview                             │
│     smartWorkbenchService.ts typed client: one method per `smart … --json` call  │
│                      │ IPC (registerSharedProcessRemoteService)                  │
│ Shared process       ▼                                                          │
│   src/vs/platform/smart/node/smartService.ts                                    │
│     execFile(<node>, [bin.js, …args, --json])   file watchers   PTY sockets     │
└──────────────────────┬──────────────────────────────────────────────────────────┘
                       │ child process (CLI calls) + unix socket (terminals)
┌──────────────────────▼──────────────────────────────────────────────────────────┐
│ resources/smartd/ = packages/server (this repo) + its own Node 24 binary        │
│   bin.js  `smart` CLI (one-shot commands, JSON output)                          │
│           `smart daemon` → smartd: keeps session PTYs alive (node-pty)          │
│           `smart mcp`    → MCP server (stdio) given to each agent CLI           │
│           `smart context`/`notify` → hooks called by Claude Code / Codex        │
│   packages/core: registry, SQLite FTS5 index, retriever, sessions, worktrees,   │
│                  CLI adapters, playbook runner, docs/threads/proposals,         │
│                  templates + answer formats, usage stats                        │
└──────────┬─────────────────────────────┬───────────────────────────┬────────────┘
           │ spawn in PTY / headless     │ read/write                │ git
   claude │ codex │ agy │ custom CLI     .smart/ in the workspace     worktrees
   (with --mcp-config → smart mcp)       ~/.smart/ (user scope)       ~/.smart/worktrees/
```

Why `smartd` is a separate Node process with its own Node binary: `better-sqlite3` and `node-pty` are native
modules built for the Node ABI, not for Electron's. Running them outside the editor also lets the same process
serve the CLI, MCP and the UI, and keeps agent terminals alive when the window closes.

## 2. Monorepo packages

| Package | Role | Main files |
|---|---|---|
| `packages/schemas` | zod schemas for agents, skills, playbooks, knowledge, `config.yaml`; generates JSON Schema into `json/` | `src/index.ts`, `src/gen-json.ts` |
| `packages/core` | All logic, no I/O framework | `registry.ts`, `chunker.ts`, `store.ts` (SQLite), `retriever.ts`, `context.ts`, `session/`, `sources.ts`, `idp.ts`, `playbookRunner.ts`, `playbook.ts`, `docs.ts`, `templates.ts`, `answers.ts`, `usage.ts` |
| `packages/server` | `smart` CLI, `smartd` daemon, MCP server | `cli.ts`, `workflows.ts`, `sessions.ts`, `daemon.ts`, `mcp.ts`, `bin.ts` |
| `packages/vscode` | Legacy M3 extension (replaced by the fork's native UI; kept for experiments) | |

Build order: `schemas → core → server` (`tsc -b`), then JSON Schema generation, then the extension.

## 3. Data and where it lives

```
<workspace>/.smart/                      committed (except the dot-folders and the ones marked †)
  config.yaml                            sources, design_docs, session, answers, cli_adapters, team_sources
  agents/<id>.md                         frontmatter (cli, model, tools, knowledge filters) + system prompt
  skills/<name>/SKILL.md                 Agent Skills format, plus scripts/ templates/ references/
  playbooks/<id>.md                      steps as `## id` + ```yaml``` block + prompt
  knowledge/**/*.md                      knowledge entries (frontmatter: title, tags, applies_to, status)
  templates/<docs|reports|answers>/      repo overrides of user templates
  evals/retrieval.yaml, evals/agents/    retrieval and agent evals
  .index/index.db                    †   SQLite FTS5 index (rebuildable)
  .runs/                             †   sessions/<id>.json + events, playbooks/<run>.json, usage.jsonl
  .sources/<name>/                   †   shallow clones of external git sources
  threads/                           †   doc Q&A threads (commit with design_docs.threads.commit: true)
  proposals/                         †   pending doc / knowledge proposals
  tmp/                               †   image crops sent to agents

~/.smart/            (SMART_HOME for runtime data, SMART_USER_DIR for the user scope; both default here)
  agents/ skills/ knowledge/ …           user-scope resources (lowest priority)
  templates/<docs|reports|answers>/      user templates (edited from the Templates view)
  worktrees/<repo>/<session>/            one git worktree per editing session, branch smart/<session>
  smartd.sock                            daemon socket (SMART_SOCKET overrides; long paths fall back to $TMPDIR)
```

Scopes resolve `workspace > team > user` when ids collide.

## 4. Main flows

### 4.1 Retrieval

1. The registry loads `.smart/**` from all scopes and validates it with the schemas.
2. The indexer chunks knowledge by heading into SQLite FTS5 (`.smart/.index/index.db`), refreshed on change.
3. Agents get knowledge two ways:
   - **auto-inject** before each turn: Claude Code's `UserPromptSubmit` hook runs `smart context`; for Codex /
     Antigravity it is prepended to the first prompt;
   - **on demand** through MCP tools `search_knowledge`, `read_knowledge`, `list_skills`, `load_skill`,
     `read_skill_file`, `get_playbook`, `list_playbooks`.
4. Results carry citations `[kb:<id>#<section>]`; agents are asked to cite them.

### 4.2 Sessions

`smart new` creates a worktree (when the agent edits files), writes per-session MCP config and hooks, and
starts the CLI in a PTY owned by `smartd`. The editor's terminal attaches to that PTY over the socket. Hooks
(`smart notify`) move the session between states (Running, Waiting for you, Needs review, Idle). Review shows the
worktree diff; Finish merges, opens a PR, or discards.

### 4.3 Playbooks

`playbookRunner.ts` runs steps in order, each in a headless session of the step's agent/CLI. State is saved to
`.smart/.runs/playbooks/<run>.json` after each step, so runs survive restarts. Checkpoints pause the run for
approve / reject; `when:` skips steps; outputs come from `set_output` or a trailing ```json block.

### 4.4 Docs area, threads and proposals

Design docs are matched by `design_docs.types` globs. A question on a selection (diagram message, text range,
image/HTML region) becomes a thread in `.smart/threads/`. Agents never write docs or knowledge directly; they
call `propose_doc_edit`, `propose_doc_create`, `propose_knowledge_edit` or `write_knowledge`, which create
proposals the user accepts in the UI. "Chốt" folds a thread's conclusion into the doc or a new ADR.

### 4.5 Answer formats

`answers.ts` + `answers/<name>` templates (built-ins in `templates.ts`, overridable in `~/.smart/templates/answers`
and `.smart/templates/answers`):

```
pick format (doc ask: from the selection; playbook step: `format:`)
  → append answerInstructions(format) to the prompt
  → run the turn (runFormatted)
  → trimToFormat: drop narration before the first heading
  → checkAnswer: missing required sections? longer than 1.5 × max_words?
      yes and answers.repair ≠ false → one repair turn in the same session → check again
  → store AnswerCheck on the thread entry / step run; UI shows a badge
```

Free-form terminal sessions are never constrained.

### 4.6 Usage log and statistics

`usage.ts`:

- `logUsage` appends one JSON line per event to `.smart/.runs/usage.jsonl` and never throws. Writers:
  `mcp.ts` (`kb_search` with the returned ids, `kb_read`, `skill_load`, `skill_file`), the `smart context` hook
  and the first-prompt injector (`kb_inject`).
- `usageStats(root, registry, {days, agent, cli, playbook})` joins that log with session records/events (tool
  calls, `[kb:…]` citations), playbook runs (steps that declare skills) and threads/steps (format checks). It
  returns overview rates, a daily series, and per-skill, per-knowledge, per-agent and per-playbook tables.
- `smart stats [--json]` prints it; the editor's dashboard calls `smart stats --json` and renders it.

All of this is local to the workspace; nothing is sent over the network.

## 5. Editor integration points

The fork keeps its diff against upstream small so the monthly rebase stays feasible:

- Smart-owned folders (never conflict): `src/vs/platform/smart`, `src/vs/workbench/contrib/smart`,
  `scripts/smart`, `extensions/theme-smart` (and `extensions/smart-ide`, reserved for the old built-in extension).
- Upstream files touched only at `SMART:` markers listed in `scripts/smart/hooks.txt` (7 markers), plus
  `product.json` and `build/lib/i18n.resources.json`. `scripts/smart/check-hooks.sh` enforces this and runs as
  part of the macOS build.
- Editor settings: `smart.nodePath`, `smart.cliPath` (empty = bundled `resources/smartd`), `smart.layout`.
- Smart starts `smartd` and agents only in trusted workspaces (Workspace Trust).

## 6. External dependencies at runtime

| Needed for | Dependency |
|---|---|
| Everything | `git` (worktrees, source sync, breaking-change checks against a ref) |
| Agent sessions | at least one agent CLI: `claude` (Claude Code), `codex`, `agy`, or a custom CLI; each logged in with its own account / API key |
| PlantUML rendering (optional) | `plantuml` on PATH, `SMART_PLANTUML`, or `design_docs.plantuml.server` (sends the diagram text off the machine) |
| PRs on Finish (optional) | a git remote; `gh` for GitHub PRs |
| Vulnerability checks (optional) | network access to OSV, only when the `vuln-db` source has `enabled: true` |
