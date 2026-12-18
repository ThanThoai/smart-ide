---
name: code-review
description: Review một thay đổi code theo quy ước dự án. Dùng khi được nhờ review diff, PR hoặc một hàm.
tags: [review]
---
## Các bước
1. Đọc diff, xác định module bị ảnh hưởng.
2. Tìm quy ước liên quan bằng `search_knowledge` (tag `conventions`).
3. Kiểm tra: đặt tên, xử lý lỗi theo [kb:conventions/api-errors], TTL và key Redis theo [kb:conventions/redis].
4. Mỗi nhận xét phải kèm citation.
