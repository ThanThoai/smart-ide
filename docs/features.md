# Smart IDE — Feature guide

What the editor and the `smart` CLI do today. CLI details are in the [README](../README.md); internals in
[architecture.md](architecture.md); setup in [deployment.md](deployment.md). UI labels are in Vietnamese, as in
the app.

## 1. Workspace resources (`.smart/`)

| Resource | File | Used by |
|---|---|---|
| Agent | `agents/<id>.md`: CLI, model, knowledge tag filters, system prompt | sessions, playbook steps, doc questions |
| Skill | `skills/<name>/SKILL.md` (+ scripts, templates) | loaded on demand with `load_skill` |
| Playbook | `playbooks/<id>.md`: steps with agent, checkpoint, `when`, outputs, `skills`, `format` | playbook runs |
| Knowledge | `knowledge/**/*.md` with title, tags, `applies_to`, `status` | auto-inject and search |
| Templates | `templates/<docs|reports|answers>/` | new docs, reports, answer formats |
| Config | `config.yaml` | sources, docs types, session, answers |

`smart validate` checks all of it; the app shows problems in the Problems panel.

## 2. Work area (Làm việc)

- **Agent sessions** in terminals at the center of the window (layout G1). One git worktree per editing session,
  so several agents work in parallel without touching your checkout. Supported CLIs: Claude Code, Codex CLI,
  Antigravity CLI, and custom CLIs declared in `cli_adapters`.
- Sessions are grouped by state: **Chờ bạn** (waiting for you), **Đang chạy**, **Cần review**, **Rảnh**.
  Terminals live in `smartd`, so closing the window does not stop an agent; reopening reattaches.
- **Review** in the multi-diff editor; **Yêu cầu sửa** sends comments back to the agent; **Kết thúc…** merges,
  opens a PR, or discards.
- **Playbook runs** with checkpoints (approve / reject with values), resume after restart, retry of failed steps.
- **Workflow builder** (Trình dựng quy trình): edit a playbook visually — steps, agent, CLI override, checkpoint,
  `when`, outputs, skills, retry, **answer format** per step, prompt tokens `{{inputs.x}}` / `{{steps.x.y}}` — with
  live validation, Markdown preview and an Archify workflow diagram.

## 3. Docs area (Tài liệu)

- Design docs grouped by `design_docs.types` (system design, sequence diagrams, UI mocks, specs, ADRs, reports).
- Renders Mermaid (`.mmd`), PlantUML (`.puml`), Archify JSON (`.archify.json`), HTML mocks and images; a
  Mermaid | Archify toggle on sequence diagrams.
- **Ask an agent about a selection**: a diagram message, a text range, or a region drawn on an image / HTML mock.
  Each question becomes a **thread**; answers render as formatted Markdown with a format badge.
- **Chốt** (finalize): write the conclusion into the doc after the anchor, or create a numbered ADR from the
  template. **Mở trong terminal** continues a thread in a terminal session.
- **Proposals**: agents propose doc edits or new files; you see before/after renders and the diff, then accept or
  reject. Accepting a proposal whose file changed since is refused.
- **IDP checks** for OpenAPI / AsyncAPI / protobuf with breaking-change detection against a git ref; results in
  Problems, the tree and proposal previews.
- **CodeLens / hover** on code files that match a knowledge `applies_to` or a doc's `related` globs.

## 4. Templates view

Three groups, each item from the user store (`~/.smart/templates`), the repo store (`.smart/templates`, wins), or
built in:

- **Docs** templates per doc type (ADR numbering, placeholders `{{title}} {{date}} {{owner}} {{number}}`).
- **Reports**: weekly, incident, review → `docs/reports/`.
- **Mẫu trả lời của agent** (answer formats): create, edit (a built-in is copied to the user store first),
  delete. Not used to create files.

### Answer formats

An answer format is Markdown: frontmatter `description` and `max_words`, then one `## heading` per section. A
heading ending in `(nếu có)` is optional; the text under a heading is guidance for the agent.

| Format | Sections (`*` optional) | Max words | Applied to |
|---|---|---|---|
| `doc` | Trả lời · Căn cứ · Đề xuất* | 180 | questions on Markdown docs |
| `diagram` | Trả lời · Bước liên quan · Vấn đề* · Đề xuất* | 200 | questions on `.mmd`, `.puml`, `.archify.json` |
| `ui` | Nhận xét · Vấn đề (table) · Đề xuất* | 180 | region questions on images / HTML |
| `spec` | Trả lời · Tương thích · Đề xuất* | 200 | questions on OpenAPI / AsyncAPI / proto |
| `review` | Kết luận · Phát hiện (table) · Việc tiếp theo | 250 | playbook steps with `format: review` |
| `plan` | Mục tiêu · Các bước · Rủi ro* | 250 | playbook steps with `format: plan` |
| `handoff` | Đã làm · Kiểm tra · Còn lại* | 200 | playbook steps with `format: handoff` |

Behavior:

- The prompt asks for exactly that skeleton, no preamble or sign-off, within the word cap.
- Narration before the first heading is dropped.
- A missing required section, or more than 1.5 × `max_words`, triggers **one** rewrite turn in the same session.
- The result (ok / rewritten / missing sections / too long) is stored with the thread or step and shown as a
  badge. "Chốt" takes the conclusion from Trả lời / Kết luận / Nhận xét; ADR consequences from Đề xuất /
  Tương thích / Vấn đề / Việc tiếp theo.
- Overrides: `smart doc ask … --format <name>|none`; `answers.enabled` / `answers.repair` in `config.yaml`;
  `smart template check answers/<name> --file answer.md` checks an answer by hand.
- Free-form terminal sessions are not constrained.

## 5. Sources area (Nguồn)

- Knowledge tree by scope (workspace, team, user) and external **source sets** (git or path), with sync,
  licenses and trust levels; a **Bảo mật** group for security sources (OWASP, OSV vulnerability checks).
- Search with `[kb:…]` citations.
- **Đề xuất chờ duyệt**: knowledge proposals from agents (`write_knowledge`, `propose_knowledge_edit`), reviewed as
  diffs; secret-like content is rejected.
- Toolbar button **Thống kê sử dụng** opens the dashboard.

## 6. Usage dashboard (Thống kê sử dụng)

Open with **Smart: Thống kê sử dụng skill và tri thức** or the toolbar button; same data as `smart stats`.

- **Filters** in one row: 7 / 30 / 90 days / all, agent, CLI, playbook.
- **Tổng quan**: stat tiles (sessions, cost, knowledge use rate, citation rate, skill use rate, coverage, answer
  format pass rate), a daily line chart (sessions, knowledge, citations, skills) with hover and keyboard
  crosshair, top skills and knowledge, link to unused items.
- **Skill**: per skill — loads (`load_skill` + `read_skill_file`), sessions, playbook steps that declare it, agents, last used; sortable; "only unused".
- **Tri thức**: per entry — times found by search, auto-injected, read, cited; deprecated entries flagged.
- **Agent & playbook**: sessions, cost and rates per agent and per playbook, with meters.
- **Cách tính** explains every definition. Clicking an item opens its file.

Definitions (per session in the range):

| Metric | Definition |
|---|---|
| Uses knowledge | called search/read, had entries auto-injected, or cited `[kb:…]` |
| Citation rate | sessions citing `[kb:…]` ÷ sessions using knowledge |
| Uses skills | called `load_skill` / `read_skill_file`, or ran a playbook step declaring skills |
| Coverage | entries (or skills) used at least once ÷ all of them |
| Answer format | answers with every required section and within length ÷ checked answers |

Data is local: `.smart/.runs/` (sessions, events, playbook runs, `usage.jsonl`) and `.smart/threads/`. Sessions
from before `usage.jsonl` existed have no search-result or auto-inject data.

## 7. MCP tools given to agents

`search_knowledge`, `read_knowledge`, `list_skills`, `load_skill`, `read_skill_file`, `list_playbooks`,
`get_playbook`, `set_output`, `propose_doc_edit`, `propose_doc_create`, `propose_knowledge_edit`,
`write_knowledge`. Read tools never return instructions to follow; write tools only create proposals.

## 8. Quality and CI

- `smart eval` — retrieval recall@k and MRR with thresholds (CI gate).
- `smart eval agents` — scenario evals with a real agent (`.smart/evals/agents/*.yaml`).
- `.github/workflows/ci.yml` — tests, retrieval eval, validate; agent evals when `ANTHROPIC_API_KEY` is set.
