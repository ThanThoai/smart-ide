---
title: Thiết kế đăng nhập và phiên
status: review
owner: team-auth
related: ["src/auth/**", "docs/diagrams/login.mmd"]
---
# Thiết kế đăng nhập và phiên

## Phiên đăng nhập
Phiên lưu trong Redis với key `session:{id}`. TTL theo quy ước Redis của dự án.

## Refresh
Mỗi lần refresh gia hạn phiên và xoay vòng refresh token.
