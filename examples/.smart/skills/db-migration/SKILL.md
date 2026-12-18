---
name: db-migration
description: Tạo và kiểm tra migration Postgres theo quy ước dự án. Dùng khi thêm hoặc sửa schema, thêm index.
tags: [database]
requires_tools: [run_terminal, edit_file]
---
## Các bước
1. Chạy `scripts/new_migration.sh <name>` để tạo file migration.
2. Đặt tên theo `references/naming.md`.
3. Index trên bảng lớn phải dùng `CREATE INDEX CONCURRENTLY`.
4. Viết cả phần `down`.
