# Smart IDE

Editor xoay quanh agent (Claude Code, Codex CLI, Antigravity CLI), skill, playbook và nguồn tri thức.
Thiết kế: [docs/design.md](docs/design.md). Giấy phép: Apache-2.0.

## Trạng thái: M5 (editor: fork Code-OSS, F1)

| Gói | Nội dung |
|---|---|
| `packages/schemas` | zod schema + JSON Schema (`json/`) cho agent, skill, playbook, knowledge, `config.yaml` |
| `packages/core` | registry (`.smart/` theo phạm vi workspace > team > user), index SQLite FTS5, retriever, auto-inject, eval; session (§7.5): git worktree, kho session `.smart/.runs/`, adapter Claude Code và Codex CLI (§7.4), review diff, merge/PR/bỏ |
| `packages/server` | `smartd` / `smart`: CLI, MCP server (stdio), daemon giữ PTY của session (`node-pty`, unix socket) |
| `packages/vscode` | Extension (bố cục G1): khu Làm việc (session theo trạng thái), khu Nguồn tri thức, terminal của session (Pseudoterminal nối vào smartd), review diff, "Yêu cầu sửa", "Kết thúc…", tìm trong nguồn |

Chưa có: embedding và nhánh vector (§15.2), đồng bộ bộ nguồn git, tool ghi hoặc đề xuất (`propose_*`, `run_playbook`, `delegate`, `approve`, `check_vulnerabilities`), playbook engine và khu Tài liệu (M4), adapter Antigravity CLI và CLI tùy chỉnh (M4), bình luận theo từng dòng trong review (hiện gửi bình luận dạng danh sách).

## Chạy

```sh
corepack pnpm install
corepack pnpm build
corepack pnpm test

node packages/server/dist/bin.js validate --root examples
node packages/server/dist/bin.js search   --root examples "dang nhap"
node packages/server/dist/bin.js eval     --root examples
```

Xem `smart --help`. Nên đặt alias: `alias smart="node $PWD/packages/server/dist/bin.js"`.

## Session (M3)

Repo cần là git repo có ít nhất một commit (mỗi session sửa file chạy trên worktree riêng
`~/.smart/worktrees/<repo>/<session>` và nhánh `smart/<session>`). Nên thêm `.smart/.runs/` và `.smart/.index/` vào `.gitignore`.

```sh
smart new --agent reviewer "Review module auth"     # tạo worktree, mở Claude Code trong terminal; Ctrl-\ để tách
smart new --agent coder --cli codex "Thêm phân trang"
smart new --agent analyst --headless "Tóm tắt kiến trúc auth"   # không tương tác, in sự kiện
smart ls                                             # Chờ bạn / Đang chạy / Cần review / Rảnh
smart attach <session>                               # gắn lại; nếu CLI đã thoát thì resume
smart review <session> [--stat]                      # diff so với nhánh gốc
smart review <session> --send "Thiếu test" --send "Đổi tên biến"   # gửi lại cho agent
smart done <session> [--merge|--pr|--discard]        # mặc định: PR nếu có remote, không thì merge
```

`<session>` nhận tiền tố duy nhất của id. Terminal của session nằm trong `smartd` (tự khởi động lần đầu, `smart daemon status|stop`), nên đóng terminal không dừng agent.

Mỗi session Claude Code được chạy với: `--session-id` (để resume), `--mcp-config` trỏ tới `smart mcp --agent <id>`, `--settings` chứa hook `UserPromptSubmit → smart context` (auto-inject) và `Stop`/`Notification → smart notify` (trạng thái), `--append-system-prompt` (body của agent), `--allowedTools mcp__smart`. Codex nhận các thứ tương đương qua `-c` (`mcp_servers.smart`, `developer_instructions`, `notify`); auto-inject được ghép vào prompt đầu vì Codex không có hook trước mỗi lượt.

**Lần đầu mở Claude Code trong một worktree**, Claude Code hỏi có tin cậy thư mục không (mặc định là "No, exit"). Chọn "Yes" trong terminal. Smart IDE không tự trả lời hộp thoại này.

Ghi đè đường dẫn CLI: `SMART_CLI_CLAUDE_CODE=/path/to/claude`, `SMART_CLI_CODEX=…`. Thư mục dữ liệu: `SMART_HOME` (mặc định `~/.smart`).

## Playbook, tài liệu, đề xuất, nguồn, eval (M4–M5)

```sh
smart playbook run feature-delivery --input ticket="Thêm phân trang"   # chạy đến checkpoint
smart playbook approve <run> [--set khóa=giá-trị] · reject <run> · resume <run>
smart docs                                   # tài liệu thiết kế theo design_docs.types
smart doc messages docs/diagrams/login.mmd   # message của sequence diagram, kèm dòng
smart doc ask docs/diagrams/login.mmd --line 8 --agent architect "TTL này có đúng quy ước không?"
smart proposals · smart proposal show|accept|reject <id>
smart sources · smart sources sync [tên]     # bộ nguồn git/path
smart eval agents --model haiku              # .smart/evals/agents/*.yaml
smart eval --min-recall 0.9 --min-mrr 0.8    # cổng CI cho truy xuất
```

Agent không bao giờ ghi thẳng tài liệu hay tri thức: chúng gọi `propose_doc_edit`, `propose_knowledge_edit`, `write_knowledge` (MCP), bạn duyệt trong khu Tài liệu / Nguồn tri thức hoặc bằng `smart proposal`. CI: `.github/workflows/ci.yml`.

## Editor (fork Code-OSS)

Editor nằm ở repo riêng `smart-ide-editor` (docs/design.md §2, §14.1). Build: `scripts/smart/bundle-smartd.sh` (đóng gói smartd từ repo này), `pnpm run compile-client`, chạy `./scripts/code.sh <repo có .smart/>`; đóng gói macOS: `scripts/smart/build-mac.sh`.

## Extension (cũ, M3)

Đã được thay bằng UI gốc trong fork (F1). Vẫn chạy được trong VS Code để thử:


```sh
corepack pnpm build
code --extensionDevelopmentPath=$PWD/packages/vscode /đường/dẫn/repo-có-.smart
```

Extension tìm CLI ở `packages/server/dist/bin.js` cạnh nó; đặt `smartIde.cliPath` nếu cài ở chỗ khác. `smartIde.terminalLocation`: `editor` (G1, mặc định) hoặc `panel`.

## Dùng với Claude Code

Thêm MCP server cho một repo có `.smart/` (đường dẫn tuyệt đối tới bản build):

```sh
claude mcp add smart -- node /đường/dẫn/smart_ide/packages/server/dist/bin.js mcp --root /đường/dẫn/repo
```

Auto-inject mỗi lượt (§6.2) qua hook `UserPromptSubmit` trong `.claude/settings.json` của repo:

```json
{ "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command",
  "command": "node /đường/dẫn/smart_ide/packages/server/dist/bin.js context" } ] } ] } }
```

`smart context` đọc JSON của hook từ stdin, tìm `.smart/` từ `cwd` và in khối `<knowledge …>`; ngoài workspace Smart thì không in gì.
