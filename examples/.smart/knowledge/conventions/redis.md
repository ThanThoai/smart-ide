---
title: Quy ước Redis
tags: [conventions, redis]
applies_to: ["src/**/redis*.ts", "src/auth/session.ts"]
status: current
---
# Quy ước Redis

## Key
Mọi key có tiền tố môi trường và tên service: `<env>:<service>:<loại>:<id>`,
ví dụ `prod:shop-api:sess:42`. Không dùng key không có tiền tố.

## TTL
Mọi key phải có TTL. Phiên đăng nhập dùng TTL 15 phút, gia hạn khi refresh.
Cache đọc dùng TTL tối đa 1 giờ.
