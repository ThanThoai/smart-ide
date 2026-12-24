# Smart IDE

An editor built around agents (Claude Code, Codex CLI, Antigravity CLI), skills, playbooks and knowledge sources.
Design: [docs/design.md](docs/design.md). License: Apache-2.0.

## Status: M5 (editor: Code-OSS fork, F1)

| Package | Contents |
|---|---|
| `packages/schemas` | zod schemas + JSON Schema (`json/`) for agents, skills, playbooks, knowledge and `config.yaml` |
| `packages/core` | registry (`.smart/` by scope: workspace > team > user), SQLite FTS5 index, retriever, auto-inject, evals; sessions (§7.5): git worktrees, session store in `.smart/.runs/`, Claude Code, Codex CLI, Antigravity CLI and custom CLI adapters (§7.4), diff review, merge/PR/discard; playbook runner, doc and knowledge proposals, design docs, git/path source sync, agent evals, OSV vulnerability checks |
| `packages/server` | `smartd` / `smart`: CLI, MCP server (stdio), daemon that keeps session PTYs alive (`node-pty`, unix socket) |
| `packages/vscode` | Legacy extension (layout G1): Work area (sessions by state), Knowledge Sources area, session terminals (Pseudoterminal attached to smartd), diff review, "Request changes", "Finish…", search in sources |

Not done yet: embeddings and the vector branch (§15.2), `run_playbook` / `delegate` / `approve` MCP tools, per-line review comments (comments are currently sent as a list), thread "Resolve" button, region selection on images/UI, IDP spec validation, doc templates and PlantUML. See docs/design.md §14 for the roadmap.

## Running

```sh
corepack pnpm install
corepack pnpm build
corepack pnpm test

node packages/server/dist/bin.js validate --root examples
node packages/server/dist/bin.js search   --root examples "dang nhap"
node packages/server/dist/bin.js eval     --root examples
```

See `smart --help`. A handy alias: `alias smart="node $PWD/packages/server/dist/bin.js"`.

The example workspace in `examples/` is sample data written in Vietnamese; the retrieval evals and tests depend on it.

## Sessions (M3)

The repo must be a git repo with at least one commit (each session that edits files runs in its own worktree
`~/.smart/worktrees/<repo>/<session>` on branch `smart/<session>`). Add `.smart/.runs/` and `.smart/.index/` to `.gitignore`.

```sh
smart new --agent reviewer "Review the auth module"   # create a worktree, open Claude Code in a terminal; Ctrl-\ to detach
smart new --agent coder --cli codex "Add pagination"
smart new --agent analyst --headless "Summarize the auth architecture"   # non-interactive, prints events
smart ls                                             # Waiting for you / Running / Needs review / Idle
smart attach <session>                               # reattach; resumes if the CLI has exited
smart review <session> [--stat]                      # diff against the base branch
smart review <session> --send "Missing tests" --send "Rename the variable"   # send back to the agent
smart done <session> [--merge|--pr|--discard]        # default: PR if there is a remote, otherwise merge
```

`<session>` accepts any unique prefix of the id. Session terminals live in `smartd` (started automatically the first time; `smart daemon status|stop`), so closing a terminal does not stop the agent.

Each Claude Code session runs with: `--session-id` (for resume), `--mcp-config` pointing to `smart mcp --agent <id>`, `--settings` containing the hooks `UserPromptSubmit → smart context` (auto-inject) and `Stop`/`Notification → smart notify` (state), `--append-system-prompt` (the agent body) and `--allowedTools mcp__smart`. Codex gets the equivalents through `-c` (`mcp_servers.smart`, `developer_instructions`, `notify`); auto-inject is prepended to the first prompt because Codex has no per-turn hook.

Agent `permissions` set to `deny` are passed to the CLI: Claude Code gets `--disallowedTools` (`edit_file` → Edit/Write/MultiEdit/NotebookEdit, `run_terminal` → Bash) and Codex gets `--sandbox read-only` for `edit_file`. A `deny` the chosen CLI cannot enforce (`run_terminal` on Codex, both on Antigravity and custom adapters) is reported as a warning by `smart validate`.

If `smart done --merge` hits a conflict, the merge is aborted and the main checkout is left as it was; the session keeps its worktree and branch so you can fix it, or finish with `--pr`.

By default agent CLIs inherit the whole environment. To limit it, list the variables they may see in `.smart/config.yaml`; a base set (`PATH`, `HOME`, `LANG`, `LC_*`, `TERM`, `XDG_*`, `SMART_*`, …) is always passed:

```yaml
session:
  env: { allow: ["ANTHROPIC_*", "OPENAI_API_KEY", "HTTPS_PROXY"] }
```

**The first time Claude Code opens in a worktree**, it asks whether you trust the folder (the default is "No, exit"). Choose "Yes" in the terminal. Smart IDE never answers this dialog for you.

Override CLI paths with `SMART_CLI_CLAUDE_CODE=/path/to/claude`, `SMART_CLI_CODEX=…`. Data directory: `SMART_HOME` (default `~/.smart`).

## Playbooks, docs, proposals, sources, evals (M4–M5)

```sh
smart playbook run feature-delivery --input ticket="Add pagination"   # run until a checkpoint
smart playbook approve <run> [--set key=value] · reject <run> · resume <run>
smart docs                                   # design docs grouped by design_docs.types
smart doc messages docs/diagrams/login.mmd   # sequence diagram messages with their lines
smart doc ask docs/diagrams/login.mmd --line 8 --agent architect "Does this TTL follow our conventions?"
smart proposals · smart proposal show|accept|reject <id>
smart sources · smart sources sync [name]    # git/path source collections
smart eval agents --model haiku              # .smart/evals/agents/*.yaml
smart eval --min-recall 0.9 --min-mrr 0.8    # CI gate for retrieval
```

Agents never write docs or knowledge directly: they call `propose_doc_edit`, `propose_knowledge_edit` or `write_knowledge` (MCP), and you review the proposal in the Docs / Knowledge Sources areas or with `smart proposal`. `propose_doc_edit` only accepts files matching `design_docs.types`, never anything under `.smart/` or `.git/`. `check_vulnerabilities` reads `package-lock.json`, `pnpm-lock.yaml` or `yarn.lock`. CI: `.github/workflows/ci.yml`.

## Editor (Code-OSS fork)

The editor lives in a separate repo, `smart-ide-editor` (docs/design.md §2, §14.1). Build: `scripts/smart/bundle-smartd.sh` (bundles smartd from this repo), `pnpm run compile-client`, then run `./scripts/code.sh <repo with .smart/>`; macOS packaging: `scripts/smart/build-mac.sh`.

## Extension (legacy, M3)

Replaced by the native UI in the fork (F1). It still runs in VS Code for experiments:

```sh
corepack pnpm build
code --extensionDevelopmentPath=$PWD/packages/vscode /path/to/repo-with-.smart
```

The extension looks for the CLI at `packages/server/dist/bin.js` next to it; set `smartIde.cliPath` if it is installed elsewhere. `smartIde.terminalLocation`: `editor` (G1, default) or `panel`.

**Themes.** The extension ships two colour themes, *Smart IDE Dark* and *Smart IDE Light* (`packages/vscode/themes/`). Pick one with *Preferences: Color Theme*; in the fork, make it the default with `"workbench.colorTheme": "Smart IDE Dark"` in the product's default settings. The accent (turmeric) is reserved for what needs you: primary buttons, the active tab, and a session waiting for input, which also highlights the status bar item. Session states have one icon and one colour each (`smartIde.sessionWaiting`, `sessionRunning`, `sessionIdle`, `sessionReview`, `sessionFailed`); other themes get default values and can override them under `workbench.colorCustomizations`.

## Using with Claude Code

Add the MCP server for a repo that has `.smart/` (absolute path to the build):

```sh
claude mcp add smart -- node /path/to/smart_ide/packages/server/dist/bin.js mcp --root /path/to/repo
```

Per-turn auto-inject (§6.2) through a `UserPromptSubmit` hook in the repo's `.claude/settings.json`:

```json
{ "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command",
  "command": "node /path/to/smart_ide/packages/server/dist/bin.js context" } ] } ] } }
```

`smart context` reads the hook JSON from stdin, finds `.smart/` from `cwd` and prints a `<knowledge …>` block; outside a Smart workspace it prints nothing.
