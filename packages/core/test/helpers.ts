import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Create a temp workspace from a map of `.smart/`-relative paths to file contents. */
export function makeWorkspace(files: Record<string, string>, base?: string): string {
  const root = base ?? mkdtempSync(join(tmpdir(), "smart-ws-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, ".smart", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  return root;
}

export const KB_AUTH = `---
title: Cơ chế xác thực
tags: [architecture, auth]
applies_to: ["src/auth/**"]
---
# Cơ chế xác thực

## Luồng đăng nhập
Người dùng đăng nhập bằng email và mật khẩu.

## Refresh token
Refresh token sống 30 ngày, lưu trong Redis theo [[conventions/redis]].
`;

export const KB_REDIS = `---
title: Quy ước Redis
tags: [conventions]
---
# Quy ước Redis

## TTL
Mọi key phải có TTL. Phiên đăng nhập dùng TTL 15 phút.
`;
