/**
 * Templates for design docs and reports. Lookup order: workspace `.smart/templates/` (the repo
 * can override), then the user's `~/.smart/templates/` (personal templates shared by every
 * repo, managed from the IDE; `$SMART_USER_DIR` overrides the location), then the built-ins below.
 *
 * Layout: `<dir>/templates/<category>/<name>.<ext>`; `category` is `docs` (name = design doc
 * type, e.g. `adr`) or `reports`. The id of a template is `<category>/<name>`.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultUserDir } from "./registry.js";

export type TemplateCategory = "docs" | "reports";
export type TemplateScope = "workspace" | "user" | "builtin";

export interface TemplateInfo {
  id: string;
  category: TemplateCategory;
  name: string;
  /** Extension(s) of generated files, e.g. `md` or `openapi.yaml`. */
  ext: string;
  /** Scope that wins for this id. */
  scope: TemplateScope;
  /** File of the winning template (absent for built-ins). */
  path?: string;
  description?: string;
  /** Lower-priority scopes this one hides. */
  shadows: TemplateScope[];
}

interface Builtin {
  ext: string;
  description: string;
  body: string;
}

export const BUILTIN_TEMPLATES: Record<string, Builtin> = {
  "docs/system-design": {
    ext: "md",
    description: "Tài liệu thiết kế hệ thống",
    body: `---
title: {{title}}
status: draft
owner: {{owner}}
related: []
---
# {{title}}

## Bối cảnh
Vấn đề cần giải quyết và vì sao bây giờ.

## Mục tiêu và ngoài phạm vi
- Mục tiêu:
- Không làm:

## Thiết kế
Thành phần, dữ liệu, giao tiếp giữa các dịch vụ.

## Luồng chính
Xem sơ đồ trong \`docs/diagrams/\`.

## Rủi ro và phương án dự phòng

## Câu hỏi mở
`,
  },
  "docs/adr": {
    ext: "md",
    description: "Ghi nhận quyết định kiến trúc (ADR)",
    body: `---
title: "{{number}}. {{title}}"
status: {{status}}
date: {{date}}
---
# {{number}}. {{title}}

## Trạng thái
{{status}}

## Bối cảnh
{{context}}

## Quyết định
{{decision}}

## Hệ quả
{{consequences}}
`,
  },
  "docs/idp": {
    ext: "openapi.yaml",
    description: "Đặc tả API (OpenAPI)",
    body: `openapi: 3.0.3
info:
  title: {{title}}
  version: 0.1.0
paths:
  /health:
    get:
      operationId: getHealth
      summary: Kiểm tra dịch vụ còn sống
      responses:
        "200":
          description: OK
`,
  },
  "docs/sequence": {
    ext: "mmd",
    description: "Sequence diagram (Mermaid)",
    body: `%% {{title}}
sequenceDiagram
    participant U as Người dùng
    participant A as API
    U->>A: Yêu cầu
    A-->>U: Phản hồi
`,
  },
  "docs/ui": {
    ext: "html",
    description: "Bản phác giao diện (HTML)",
    body: `<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8"><title>{{title}}</title>
<style>body{font-family:system-ui,sans-serif;margin:24px} .card{border:1px solid #ccc;border-radius:8px;padding:16px;max-width:360px}</style>
</head>
<body>
  <h1>{{title}}</h1>
  <div class="card">
    <label>Email <input type="email"></label>
    <button>Tiếp tục</button>
  </div>
</body>
</html>
`,
  },
  "reports/weekly": {
    ext: "md",
    description: "Báo cáo tiến độ tuần",
    body: `---
title: {{title}}
date: {{date}}
owner: {{owner}}
---
# {{title}}

## Đã xong

## Đang làm

## Vướng mắc và cần hỗ trợ

## Kế hoạch tuần tới
`,
  },
  "reports/incident": {
    ext: "md",
    description: "Báo cáo sự cố (postmortem)",
    body: `---
title: {{title}}
date: {{date}}
severity: S3
status: draft
---
# {{title}}

## Tóm tắt

## Ảnh hưởng
Ai bị ảnh hưởng, bao lâu, mức độ.

## Dòng thời gian
| Thời điểm | Sự kiện |
|---|---|
| | |

## Nguyên nhân gốc

## Khắc phục và phòng ngừa
- [ ]
`,
  },
  "reports/review": {
    ext: "md",
    description: "Báo cáo review thay đổi",
    body: `---
title: {{title}}
date: {{date}}
---
# {{title}}

## Phạm vi thay đổi

## Phát hiện
| Mức | Vị trí | Mô tả | Đề xuất |
|---|---|---|---|
| | | | |

## Kết luận
`,
  },
};

const ID = /^(docs|reports)\/[\w.-]+$/;

export class TemplateStore {
  constructor(
    readonly root: string | undefined,
    /** User scope directory (`~/.smart`); `null` disables it. */
    readonly userDir: string | null | undefined = undefined,
  ) {}

  private dirOf(scope: Exclude<TemplateScope, "builtin">): string | undefined {
    if (scope === "workspace") return this.root ? join(this.root, ".smart", "templates") : undefined;
    const u = this.userDir === undefined ? defaultUserDir() : this.userDir;
    return u ? join(u, "templates") : undefined;
  }

  private scan(scope: Exclude<TemplateScope, "builtin">): { id: string; ext: string; path: string }[] {
    const dir = this.dirOf(scope);
    const out: { id: string; ext: string; path: string }[] = [];
    if (!dir) return out;
    for (const cat of ["docs", "reports"] as const) {
      const d = join(dir, cat);
      if (!existsSync(d)) continue;
      for (const f of readdirSync(d)) {
        if (f.startsWith(".") || !f.includes(".")) continue;
        const dot = f.indexOf(".");
        out.push({ id: `${cat}/${f.slice(0, dot)}`, ext: f.slice(dot + 1), path: join(d, f) });
      }
    }
    return out;
  }

  list(category?: TemplateCategory): TemplateInfo[] {
    const byId = new Map<string, TemplateInfo>();
    const add = (scope: TemplateScope, id: string, ext: string, path?: string, description?: string) => {
      const prev = byId.get(id);
      if (prev) {
        prev.shadows.push(scope);
        return;
      }
      const [cat, name] = id.split("/") as [TemplateCategory, string];
      byId.set(id, { id, category: cat, name, ext, scope, path, description: description ?? BUILTIN_TEMPLATES[id]?.description, shadows: [] });
    };
    for (const t of this.scan("workspace")) add("workspace", t.id, t.ext, t.path);
    for (const t of this.scan("user")) add("user", t.id, t.ext, t.path);
    for (const [id, b] of Object.entries(BUILTIN_TEMPLATES)) add("builtin", id, b.ext, undefined, b.description);
    return [...byId.values()].filter((t) => !category || t.category === category).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Effective template (or a given scope's copy). */
  get(id: string, scope?: TemplateScope): { info: TemplateInfo; body: string } | undefined {
    const info = this.list().find((t) => t.id === id);
    if (!scope || scope === info?.scope) {
      if (!info) return undefined;
      return { info, body: info.path ? readFileSync(info.path, "utf8") : BUILTIN_TEMPLATES[id]!.body };
    }
    if (scope === "builtin") {
      const b = BUILTIN_TEMPLATES[id];
      return b ? { info: { ...info!, scope, path: undefined }, body: b.body } : undefined;
    }
    const hit = this.scan(scope).find((t) => t.id === id);
    return hit && info ? { info: { ...info, scope, path: hit.path, ext: hit.ext }, body: readFileSync(hit.path, "utf8") } : undefined;
  }

  /** Create or replace a template in the user (default) or workspace scope. Returns its file. */
  save(id: string, body: string, opts: { scope?: "user" | "workspace"; ext?: string } = {}): string {
    if (!ID.test(id)) throw new Error(`Id template không hợp lệ: "${id}" (dạng docs/<loại> hoặc reports/<tên>).`);
    const scope = opts.scope ?? "user";
    const dir = this.dirOf(scope);
    if (!dir) throw new Error(scope === "user" ? "Phạm vi người dùng đang tắt (--no-user)." : "Không có workspace.");
    const existing = this.scan(scope).find((t) => t.id === id);
    const ext = (opts.ext ?? existing?.ext ?? BUILTIN_TEMPLATES[id]?.ext ?? "md").replace(/^\./, "");
    if (!/^[\w]+(\.[\w]+)*$/.test(ext)) throw new Error(`Đuôi file không hợp lệ: ${ext}`);
    const [cat, name] = id.split("/");
    const file = join(dir, cat!, `${name}.${ext}`);
    if (existing && existing.path !== file) rmSync(existing.path);
    mkdirSync(join(dir, cat!), { recursive: true });
    writeFileSync(file, body);
    return file;
  }

  /** Delete a template from the user (default) or workspace scope; built-ins cannot be deleted. */
  remove(id: string, scope: "user" | "workspace" = "user"): string {
    const hit = this.scan(scope).find((t) => t.id === id);
    if (!hit) throw new Error(BUILTIN_TEMPLATES[id] && scope === "user" ? `"${id}" là template có sẵn; chỉ xóa được bản đã sửa.` : `Không có template "${id}" ở phạm vi ${scope}.`);
    rmSync(hit.path);
    return hit.path;
  }
}

export function fillTemplate(body: string, vars: Record<string, string>): string {
  return body.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => vars[k] ?? "");
}
