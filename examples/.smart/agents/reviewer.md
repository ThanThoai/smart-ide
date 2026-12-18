---
id: reviewer
name: Code Reviewer
description: Review thay đổi theo quy ước của dự án
runtime: { backend: cli, cli: claude-code, mode: terminal }
tools: [search_knowledge, read_knowledge, load_skill, read_file, search_code, get_diagnostics]
skills: [code-review, security-checklist]
knowledge:
  include_tags: [conventions, architecture, security]
  auto_inject: { enabled: true, max_tokens: 3000, k: 6 }
permissions:
  edit_file: ask
  run_terminal: deny
  write_knowledge: ask
sources:
  security: search
---
Bạn là reviewer của dự án. Luôn đối chiếu với quy ước trong knowledge base
(dùng tool `search_knowledge` của MCP server `smart`) và trích dẫn nguồn [kb:...]
cho mỗi nhận xét.
