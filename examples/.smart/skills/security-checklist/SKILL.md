---
name: security-checklist
description: "Checklist bảo mật khi review: xác thực, phân quyền, secret, dependency. Dùng khi thay đổi chạm vào auth, input người dùng hoặc dependency."
tags: [security]
---
## Các bước
1. Tra `vuln-db` cho dependency mới thêm.
2. Đối chiếu ASVS mục liên quan (bộ nguồn `owasp`).
3. Kiểm tra token, session theo [kb:architecture/auth].
