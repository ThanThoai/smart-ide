---
name: archify-diagram
description: Vẽ sơ đồ sequence hoặc workflow dạng Archify JSON IR (docs/diagrams/<tên>.archify.json) rồi đề xuất cho người dùng duyệt. Dùng khi được nhờ vẽ hoặc cập nhật sơ đồ kiến trúc, luồng gọi giữa các dịch vụ, quy trình.
tags: [docs, diagram]
requires_tools: [propose_doc_create, propose_doc_edit]
---
## Định dạng
File `docs/diagrams/<tên>.archify.json` theo JSON IR của Archify (github.com/tt-a1i/archify). Smart IDE hiển thị hai loại, `sequence` và `workflow`; file cũng chạy được với `archify finalize` để xuất HTML.

Trường bắt buộc chung: `schema_version`, `diagram_type`, `meta.title`, `meta.output` (đường dẫn .html tương đối, vd `docs/diagrams/<tên>.html`). Không thêm trường lạ.

`type` của participant/node: `frontend`, `backend`, `database`, `cloud`, `security`, `messagebus`, `external`.

### sequence (`schema_version: 1`)
- `participants[]`: `id`, `type`, `label`, tùy chọn `sublabel`.
- `messages[]`: `id`, `from`, `to`, `y` (từ 160, tăng ~28–32 mỗi message), `label`, tùy chọn `variant`: `default | emphasis | security | dashed | return`.
- Tùy chọn `segments[]`: `from`, `to` (theo y), `label` để chia giai đoạn.

### workflow (`schema_version: 2`)
- `lanes[]`: `id`, `label` (`variant: exception` cho làn xử lý lỗi).
- `nodes[]`: `id`, `lane`, `col` (0–5), `type`, `label`, tùy chọn `sublabel`, `tag`.
- `edges[]`: `from`, `to`, tùy chọn `label`, `variant` (`default | emphasis | security | dashed`), `role` (`main | branch | async | return | error`).
- Tùy chọn `mainPath`: danh sách id node của đường chính.

## Các bước
1. Đọc tài liệu thiết kế và code liên quan; dùng `search_knowledge` để lấy quy ước.
2. Giữ sơ đồ gọn: 4–8 participant hoặc 6–12 node.
3. Sơ đồ mới: gọi `propose_doc_create` với `path` = `docs/diagrams/<tên>.archify.json`, `content` = JSON (2 dấu cách thụt lề). Sửa sơ đồ có sẵn: `propose_doc_edit`.
4. Trong `rationale`, nêu nguồn đã dùng ([kb:…], file code).
