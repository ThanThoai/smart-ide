---
title: Cơ chế xác thực
tags: [architecture, auth, security]
applies_to: ["src/auth/**", "src/middleware/session.ts"]
status: current
owner: team-platform
updated: 2026-12-01
---
# Cơ chế xác thực

## Luồng đăng nhập
Người dùng đăng nhập bằng email và mật khẩu qua `POST /auth/login`. Server trả về
access token (JWT, ký bằng khóa RS256) và refresh token. Access token chỉ được giữ
trong bộ nhớ của client, không lưu localStorage.

## Refresh token
Access token sống 15 phút. Refresh token sống 30 ngày, được lưu trong Redis với key
theo quy ước [[conventions/redis]] và bị xoay vòng (rotate) mỗi lần dùng. Phát hiện
refresh token bị dùng lại thì thu hồi toàn bộ phiên của người dùng đó.

## Phân quyền
Quyền được kiểm tra ở middleware `requireRole`, không kiểm tra trong controller.
