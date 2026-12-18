---
title: Xử lý lỗi API
tags: [conventions, api]
applies_to: ["src/api/**"]
status: current
---
# Xử lý lỗi API

## Định dạng lỗi
Lỗi trả về theo RFC 9457 (problem+json) với các trường `type`, `title`, `status`,
`detail`. Không trả stack trace ra ngoài.

## Retry
Client chỉ retry với lỗi 502, 503, 504 và 429, dùng exponential backoff có jitter.
Thao tác không idempotent phải gửi kèm header `Idempotency-Key`.
