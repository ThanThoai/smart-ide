# Smart IDE — Setting up on another machine

Two parts are built separately: the `smart_ide` monorepo (CLI, daemon, MCP server) and the `smart-ide-editor`
fork (the app), which bundles a build of the first. Architecture: [architecture.md](architecture.md).

Only **macOS (arm64 / x64)** packaging has been built and tested. The CLI and MCP server run anywhere Node 24
runs; Windows and Linux app builds are not done yet (design.md §14, M6).

## 1. Prerequisites

| Tool | Version | Why |
|---|---|---|
| Node.js | **24.22.3** (the fork's `.nvmrc`); the monorepo needs ≥ 22.13 | Use the same Node 24 for both repos: smartd's native modules are built for the Node that bundles them |
| corepack | ships with Node | provides pnpm (`pnpm@10.34.10` for the monorepo, `pnpm@12.26.0` for the fork) |
| git | any recent | worktrees, sources, rebase |
| Xcode Command Line Tools, Python 3 | macOS | native modules and the Code-OSS build |
| Disk / RAM | ~15 GB free, 16 GB RAM recommended | the Code-OSS checkout and build |
| Agent CLI | at least one | `claude` (`npm i -g @anthropic-ai/claude-code`, then log in), `codex`, or `agy` |
| PlantUML | optional | `brew install plantuml` to render `.puml` locally |
| gh | optional | PRs from "Finish" |

With nvm:

```sh
nvm install 24.22.3 && nvm use 24.22.3
corepack enable
```

## 2. Get the sources

Place both repos side by side; the scripts assume `../smart_ide` relative to the fork.

```sh
mkdir -p ~/Work && cd ~/Work
git clone https://github.com/ThanThoai/smart-ide.git smart_ide
cd smart_ide && git checkout develop && cd ..
```

The fork's own commits (branch `smart/main` on top of upstream tag `1.151.0`) currently exist **only on the
development machine**; its `origin` is `microsoft/vscode`. Move them in one of two ways.

**A. Through a remote (recommended).** On the development machine, once:

```sh
cd smart-ide-editor
git remote add smart <your-private-repo-url>
git push smart smart/main
```

On the new machine:

```sh
git clone --filter=blob:none https://github.com/microsoft/vscode smart-ide-editor
cd smart-ide-editor
git remote add smart <your-private-repo-url>
git fetch smart smart/main && git checkout -b smart/main smart/smart/main
```

**B. Through a git bundle (no server).** On the development machine:

```sh
cd smart-ide-editor
git bundle create ~/smart-main.bundle 1.151.0..smart/main
```

Copy the file, then on the new machine:

```sh
git clone --filter=blob:none --branch 1.151.0 https://github.com/microsoft/vscode smart-ide-editor
cd smart-ide-editor
git fetch ~/smart-main.bundle smart/main:smart/main && git checkout smart/main
```

Check: `cat scripts/smart/UPSTREAM` prints `1.151.0` and `ls src/vs/workbench/contrib/smart/browser` lists
`smartDashboard.ts`.

## 3. Build and test the monorepo

```sh
cd ~/Work/smart_ide
corepack pnpm install
corepack pnpm build
npx vitest run                     # expect all tests to pass (80 at the time of writing)

alias smart="node $PWD/packages/server/dist/bin.js"
smart validate --root examples --no-user
smart eval --root examples --no-user -k 5 --min-recall 0.9 --min-mrr 0.8
```

At this point the CLI and MCP server work on their own (see README: "Using with Claude Code").

## 4. Build the editor

```sh
cd ~/Work/smart-ide-editor
corepack pnpm install              # first run takes a while
scripts/smart/bundle-smartd.sh ../smart_ide
```

`bundle-smartd.sh` builds the monorepo, deploys `@smart-ide/server` with hoisted production dependencies into
`resources/smartd/server`, copies the current `node` binary to `resources/smartd/node` (override with
`SMART_NODE=/path/to/node`), copies Mermaid to `resources/smartd/assets`, and smoke-tests that
`better-sqlite3` and `node-pty` load. It must print `[smart] bundled smartd → …`.

**Development run** (unpackaged):

```sh
corepack pnpm run compile-client
./scripts/code.sh /path/to/a/repo-with-.smart
```

**Packaged macOS app:**

```sh
scripts/smart/build-mac.sh arm64   # or x64 → ../VSCode-darwin-<arch>/Smart IDE.app
```

The build runs `scripts/smart/check-hooks.sh` first; it must print `[smart] hooks OK (7 markers, base 1.151.0)`.

The app is **not signed or notarized** yet. After copying it to another Mac, clear the quarantine flag once:

```sh
xattr -dr com.apple.quarantine "/Applications/Smart IDE.app"
```

## 5. Prepare a workspace

A Smart workspace is a git repository with at least one commit and a `.smart/` folder. Start from the example:

```sh
cd /path/to/your/repo
cp -R ~/Work/smart_ide/examples/.smart .smart          # sample agents, skills, playbooks, knowledge (Vietnamese)
cat >> .gitignore <<'EOF'
.smart/.index/
.smart/.runs/
.smart/threads/
.smart/tmp/
.smart/.sources/
.smart/proposals/
EOF
smart validate                                          # or validate from the app
```

Then edit `.smart/config.yaml` (sources, `design_docs.types`, `session.on_done`, `answers`) and the agents.

Open the folder in Smart IDE and **trust the workspace**: Smart starts `smartd` and agents only in trusted
workspaces. The first time Claude Code opens in a session worktree it asks whether to trust that folder; answer
"Yes" in the terminal (Smart never answers it for you).

## 6. Configuration reference

**Environment variables** (read by smartd / the CLI):

| Variable | Default | Effect |
|---|---|---|
| `SMART_HOME` | `~/.smart` | runtime data: worktrees, daemon socket |
| `SMART_USER_DIR` | `~/.smart` | user-scope resources and templates |
| `SMART_SOCKET` | `$SMART_HOME/smartd.sock` | daemon socket path |
| `SMART_ROOT` | found from the cwd | workspace root for CLI commands |
| `SMART_PLANTUML` | `plantuml` | local PlantUML command |
| `SMART_CLI_CLAUDE_CODE`, `SMART_CLI_CODEX` | on PATH | agent CLI paths |
| `SMART_NODE` | `node` on PATH | Node copied by `bundle-smartd.sh` |

**Editor settings:** `smart.nodePath`, `smart.cliPath` (empty: the bundled `resources/smartd`; point it at
`~/Work/smart_ide/packages/server/dist/bin.js` to use a live monorepo build without rebundling), `smart.layout`.

**`.smart/config.yaml` keys:** `sources`, `team_sources`, `design_docs` (`types`, `threads.commit`,
`plantuml.command|server`), `session.on_done` (`ask|pr|merge`), `cli_adapters`, and `answers`:

```yaml
answers:
  enabled: true     # false: doc questions are not given an answer format
  repair: true      # false: no rewrite turn when an answer breaks its format
```

## 7. Check the deployment

1. `smart --help` and `smart validate` work in the workspace.
2. Open the workspace in the app: the Work, Docs (Tài liệu) and Sources (Nguồn) areas appear; no "smart CLI not
   found" error.
3. Sources › search returns knowledge entries with `[kb:…]` citations.
4. Docs area › open a `.mmd` diagram, select a message, ask an agent: the answer card shows the "đúng mẫu" badge.
5. Templates view shows "Mẫu trả lời của agent · 7".
6. Command palette › **Smart: Thống kê sử dụng skill và tri thức** opens the dashboard; after a session that
   searches knowledge, `.smart/.runs/usage.jsonl` has new lines.
7. Work area › new session with Claude Code: terminal opens; Finish merges or discards the worktree.

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `bundle-smartd.sh` smoke test fails to load `better-sqlite3` / `node-pty` | The monorepo's `node_modules` were installed with a different Node major. `rm -rf node_modules packages/*/node_modules && corepack pnpm install` with Node 24, then bundle again |
| `pnpm: command not found` in `build-mac.sh` | run `corepack enable` (or put a `pnpm` shim that calls `corepack pnpm` on PATH) |
| `build-mac.sh` stops after `check-hooks` | An upstream file changed without a `SMART:` marker, or `hooks.txt` is out of date. Read the diff it prints; Smart-only code belongs in the owned folders |
| Bundle error "U+2014 widens the desktop workbench startup bundle" | Upstream rejects non-Latin-1 characters in bundled strings. In webview scripts embedded as `String.raw`, write `\uXXXX` escapes |
| "smart CLI not found" in the app | `resources/smartd` missing (run `bundle-smartd.sh` before building) or `smart.cliPath` points to a wrong path |
| Diagrams show as text | Mermaid asset missing: rebundle, or with `smart.cliPath` make sure the monorepo has `node_modules/mermaid` |
| `.puml` does not render | install PlantUML or set `SMART_PLANTUML`; `design_docs.plantuml.server` is opt-in because it sends the diagram text out |
| Daemon socket error on a long home path | set `SMART_SOCKET` to a short path (macOS limits socket paths to ~104 bytes; Smart already falls back to `$TMPDIR`) |
| Agent session exits at start | the agent CLI is not logged in or not on PATH; run it once by hand, or set `SMART_CLI_CLAUDE_CODE` |
| App will not open on another Mac | unsigned build; clear quarantine (section 4) |

## 9. Keeping the fork up to date

Upstream stable releases are adopted with `scripts/smart/rebase.sh <tag>` (e.g. `1.152.0`): it creates a backup
branch, rebases `smart/main`, updates `scripts/smart/UPSTREAM` and reruns `check-hooks.sh`. Then
`corepack pnpm install`, `pnpm run compile-client`, and
`node_modules/.bin/tsc -p src/tsconfig.json --noEmit`.
