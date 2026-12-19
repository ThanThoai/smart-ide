# Smart IDE

An editor built around agents (Claude Code, Codex CLI, Antigravity CLI), skills, playbooks and knowledge sources.
Design: [docs/design.md](docs/design.md). License: Apache-2.0.

| Doc | Read it for |
|---|---|
| [docs/features.md](docs/features.md) | what the editor and CLI do: areas, docs, templates, answer formats, dashboard |
| [docs/architecture.md](docs/architecture.md) | the system as built: processes, packages, data layout, main flows |
| [docs/deployment.md](docs/deployment.md) | setting up both repos on another machine, building the app, configuration, troubleshooting |
| [docs/design.md](docs/design.md) | original design, decisions and roadmap |

## Status: M5 (editor: Code-OSS fork, F1)

| Package | Contents |
|---|---|
| `packages/schemas` | zod schemas + JSON Schema (`json/`) for agents, skills, playbooks, knowledge and `config.yaml` |
| `packages/core` | registry (`.smart/` by scope: workspace > team > user), SQLite FTS5 index, retriever, auto-inject, evals; sessions (§7.5): git worktrees, session store in `.smart/.runs/`, Claude Code, Codex CLI, Antigravity CLI and custom CLI adapters (§7.4), diff review, merge/PR/discard; playbook runner, doc and knowledge proposals, design docs, git/path source sync, agent evals, OSV vulnerability checks |
| `packages/server` | `smartd` / `smart`: CLI, MCP server (stdio), daemon that keeps session PTYs alive (`node-pty`, unix socket) |
| `packages/vscode` | Legacy extension (layout G1): Work area (sessions by state), Knowledge Sources area, session terminals (Pseudoterminal attached to smartd), diff review, "Request changes", "Finish…", search in sources |

Not done yet: embeddings and the vector branch (§15.2), `run_playbook` / `delegate` / `approve` MCP tools, per-line review comments (comments are currently sent as a list), parallel (DAG) playbook steps. See docs/design.md §14 for the roadmap.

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

Docs area (§4.7), templates and the workflow builder:

```sh
smart doc new adr "Use Redis for sessions"   # from the type's template; ADRs are numbered
smart doc messages docs/diagrams/pay.puml    # Mermaid (.mmd) and PlantUML (.puml) messages
smart doc render docs/diagrams/pay.puml      # PlantUML → SVG (local plantuml, or design_docs.plantuml.server)
smart doc ask docs/ui/login.html --rect 0.1,0.3,0.5,0.2 --quote '<button>…' --agent architect "Is this clear?"
smart doc thread resolve <thread> --to doc|adr [--text "…"]   # "Chốt": fold the conclusion into the doc or a new ADR
smart doc thread prompt <thread>             # continue a thread in a terminal session
smart doc check [file] [--base HEAD]         # OpenAPI/AsyncAPI/protobuf checks + breaking changes vs a git ref
smart templates · smart template show|new|edit|delete <docs/<type>|reports/<name>>
smart report new weekly "Week 51"            # reports from ~/.smart/templates/reports (repo .smart/templates overrides)
smart related                                # knowledge applies_to + doc related globs (CodeLens on code files)
smart playbook model <id> · smart playbook validate|save --data '<json>'   # backs the visual workflow builder
```

Archify (github.com/tt-a1i/archify) diagrams: `docs/diagrams/*.archify.json` (`sequence` and `workflow` JSON IR) render natively in the Docs area; Mermaid/PlantUML sequence diagrams can switch to an Archify view and export `.archify.json`; the workflow builder draws playbooks as Archify workflows. Agents draw them with the `archify-diagram` skill and the MCP tool `propose_doc_create`.

Templates live per user in `~/.smart/templates/<docs|reports>/<name>.<ext>` (`SMART_USER_DIR` moves it); a repo can override them in `.smart/templates/`. Placeholders: `{{title}}`, `{{date}}`, `{{owner}}`, `{{number}}` (ADR) and, for ADRs created by "Chốt", `{{context}}` / `{{decision}}`.

Answer formats (`answers/<name>` templates, same stores) fix the shape of answers that Smart asks for and keeps: `smart doc ask` picks `doc`, `diagram`, `ui` or `spec` from the selection (`--format <name>|none` overrides), and a playbook step can set `format: plan|review|handoff|…`. Each `## heading` is a required section (suffix `(nếu có)` makes it optional) and `max_words` caps the length. The prompt asks the agent to answer in that skeleton with no preamble; narration before the answer is dropped, and an answer that misses a required section (or runs past 1.5 × `max_words`) gets one rewrite turn in the same session (`answers.repair: false` in `.smart/config.yaml` turns that off, `answers.enabled: false` turns formats off for doc questions). The result of the check is stored on the thread / step and shown on the thread card. "Chốt" takes the conclusion from the `Trả lời` / `Kết luận` / `Nhận xét` section, and an ADR's consequences from `Đề xuất`. `smart template check answers/<name> --file <answer.md>` checks an answer by hand. Free-form terminal sessions are not constrained.

Agents never write docs or knowledge directly: they call `propose_doc_edit`, `propose_knowledge_edit` or `write_knowledge` (MCP), and you review the proposal in the Docs / Knowledge Sources areas or with `smart proposal`. CI: `.github/workflows/ci.yml`.

## Usage dashboard

How much agents use the project's skills and knowledge, in the spirit of Devin's usage dashboards. Everything is computed locally from the workspace; nothing is sent anywhere.

```bash
smart stats                      # last 30 days: rates, per-skill and per-knowledge usage
smart stats --days 7 --agent analyst --cli claude-code --playbook feature-delivery --json
```

In the editor: **Smart: Thống kê sử dụng skill và tri thức** (or the graph button in the Nguồn view) opens a dashboard with four tabs: Tổng quan (KPI tiles and a daily chart), Skill, Tri thức, and Agent & playbook. Filters: 7/30/90 days or everything, agent, CLI, playbook.

Data: session records and events in `.smart/.runs/` (tool calls, `[kb:…]` citations in answers), plus `.smart/.runs/usage.jsonl`, which smartd appends to on every `search_knowledge` (with the entries it returned), `read_knowledge`, `load_skill`, `read_skill_file` and every auto-inject. Answer-format checks come from threads and playbook runs.

Definitions, per session in the range:

- **uses knowledge**: searched or read the knowledge base, had entries auto-injected, or cited `[kb:…]`;
- **citation rate**: sessions whose answer cites `[kb:…]` divided by sessions that use knowledge;
- **uses skills**: called `load_skill` / `read_skill_file`, or ran a playbook step that declares `skills:`;
- **coverage**: knowledge entries / skills used at least once in the range, out of all of them;
- **answer format**: answers (threads, playbook steps) that have every required section and are not too long.

Sessions from before the usage log existed still count tool calls and citations, but not search results or auto-inject.

## Editor (Code-OSS fork)

The editor lives in a separate repo, `smart-ide-editor` (docs/design.md §2, §14.1). Full setup steps: [docs/deployment.md](docs/deployment.md). Build: `scripts/smart/bundle-smartd.sh` (bundles smartd from this repo), `pnpm run compile-client`, then run `./scripts/code.sh <repo with .smart/>`; macOS packaging: `scripts/smart/build-mac.sh`.

## Extension (legacy, M3)

Replaced by the native UI in the fork (F1). It still runs in VS Code for experiments:

```sh
corepack pnpm build
code --extensionDevelopmentPath=$PWD/packages/vscode /path/to/repo-with-.smart
```

The extension looks for the CLI at `packages/server/dist/bin.js` next to it; set `smartIde.cliPath` if it is installed elsewhere. `smartIde.terminalLocation`: `editor` (G1, default) or `panel`.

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
