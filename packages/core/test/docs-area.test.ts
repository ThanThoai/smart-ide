import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  askPrompt,
  breakingChanges,
  checkSpec,
  createDoc,
  createReport,
  diagramMessages,
  docTypeOf,
  listDesignDocs,
  ProposalStore,
  shortTitle,
  encodePlantUml,
  plantUmlMessages,
  readPlaybookModel,
  Registry,
  relatedFor,
  relatedIndex,
  renderPlantUml,
  resolveThread,
  serializePlaybook,
  TemplateStore,
  threadPrompt,
  ThreadStore,
  validatePlaybookModel,
  type PlaybookModel,
} from "../src/index.js";
import { KB_AUTH, makeWorkspace } from "./helpers.js";

function write(root: string, files: Record<string, string>) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

const DESIGN = `---
title: Thanh toán
related: ["src/payments/**"]
---
# Thanh toán

## Luồng
Gọi cổng thanh toán.
`;

describe("PlantUML (§4.7)", () => {
  it("maps messages to lines and encodes for the server", () => {
    const src = `@startuml
actor U
participant "API Gateway" as G
U -> G : POST /pay
G --> U : 202 Accepted
' note
G ->> "Billing" : charge(amount)
@enduml`;
    const msgs = plantUmlMessages(src);
    expect(msgs.map((m) => [m.line, m.from, m.to, m.text])).toEqual([
      [4, "U", "G", "POST /pay"],
      [5, "G", "U", "202 Accepted"],
      [7, "G", "Billing", "charge(amount)"],
    ]);
    expect(diagramMessages("a.puml", src)).toHaveLength(3);
    expect(diagramMessages("a.md", src)).toEqual([]);
    // Reference value from the PlantUML text encoding.
    expect(encodePlantUml("Bob -> Alice : hello")).toBe("SyfFKj2rKt3CoKnELR1Io4ZDoSa70000");
  });

  it("renders with a local command, falls back to an opt-in server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "puml-"));
    const fake = join(dir, "plantuml");
    writeFileSync(fake, "#!/bin/sh\necho \"<svg>$(cat | wc -l | tr -d ' ') $*</svg>\"\n");
    chmodSync(fake, 0o755);
    expect(await renderPlantUml("a\nb\n", { command: fake })).toContain("<svg>2 -tsvg -pipe");
    await expect(renderPlantUml("x", { command: join(dir, "missing") })).rejects.toThrow(/Không tìm thấy PlantUML/);
    const urls: string[] = [];
    const svg = await renderPlantUml("Bob -> Alice : hello", {
      command: join(dir, "missing"),
      server: "https://puml.example/",
      fetcher: async (u) => (urls.push(u), { ok: true, status: 200, text: async () => "<svg/>" }),
    });
    expect(svg).toBe("<svg/>");
    expect(urls).toEqual(["https://puml.example/svg/SyfFKj2rKt3CoKnELR1Io4ZDoSa70000"]);
  });
});

describe("threads: Chốt and Mở trong terminal (§4.7)", () => {
  it("resolves into the doc after the anchor, or into a numbered ADR", () => {
    const root = makeWorkspace({});
    write(root, { "docs/design/pay.md": DESIGN, "docs/diagrams/pay.mmd": "sequenceDiagram\n    A->>B: charge\n    B-->>A: ok\n" });
    const store = new ThreadStore(root);
    const t1 = store.append({ at: "2026-12-18T01:00:00Z", path: "docs/diagrams/pay.mmd", anchor: { line_start: 2, line_end: 2, quote: "    A->>B: charge" }, agent: "architect", question: "Có cần idempotency key?", answer: "Có. Gửi header Idempotency-Key cho mỗi lần charge.\n\nChi tiết thêm…", session: "s1", proposals: [] });
    const t2 = store.append({ at: "2026-12-18T02:00:00Z", path: "docs/design/pay.md", anchor: { line_start: 7, line_end: 7, quote: "## Luồng" }, agent: "architect", question: "Retry thế nào?", answer: "Retry tối đa 3 lần với backoff.", session: "s2", proposals: [] });
    expect(store.counts()).toEqual({ "docs/diagrams/pay.mmd": { open: 1, resolved: 0 }, "docs/design/pay.md": { open: 1, resolved: 0 } });

    // Lines inserted above the anchor: the quote re-finds it.
    writeFileSync(join(root, "docs/diagrams/pay.mmd"), "%% header\n" + readFileSync(join(root, "docs/diagrams/pay.mmd"), "utf8"));
    const r1 = resolveThread(root, t1.id, { to: "doc" });
    expect(r1.path).toBe("docs/diagrams/pay.mmd");
    expect(readFileSync(join(root, "docs/diagrams/pay.mmd"), "utf8").split("\n").slice(2, 4)).toEqual([
      "    A->>B: charge",
      expect.stringMatching(/^%% Chốt \d{4}-\d\d-\d\d: Có\. Gửi header Idempotency-Key cho mỗi lần charge\.$/),
    ]);
    expect(() => resolveThread(root, t1.id, { to: "doc" })).toThrow(/đã chốt/);

    const r2 = resolveThread(root, t2.id.slice(0, 8), { to: "adr", title: "Chính sách retry thanh toán", text: "Retry 3 lần, backoff mũ.", userDir: null });
    expect(r2.path).toBe("docs/adr/0001-chinh-sach-retry-thanh-toan.md");
    const adr = readFileSync(join(root, r2.path), "utf8");
    expect(adr).toContain("# 1. Chính sách retry thanh toán");
    expect(adr).toContain("## Quyết định\nRetry 3 lần, backoff mũ.");
    expect(adr).toContain("Retry thế nào?");
    expect(store.list("docs/design/pay.md")[0]!.resolved).toMatchObject({ to: "adr", path: r2.path });
    expect(store.counts()["docs/design/pay.md"]).toEqual({ open: 0, resolved: 1 });
    expect(threadPrompt(store.get(t1.id))).toContain("Câu hỏi trước: Có cần idempotency key?");
  });

  it("old entries without id still load; rect anchors produce an image prompt", () => {
    const root = makeWorkspace({});
    const store = new ThreadStore(root);
    store.append({ at: "x", path: "docs/ui/login.png", anchor: { line_start: 1, rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 }, image: ".smart/tmp/crops/a.png" }, agent: "a", question: "q", answer: "a", session: "s", proposals: [] });
    expect(store.list("docs/ui/login.png")[0]!.id).toMatch(/^th-/);
    const p = askPrompt("docs/ui/login.png", "", { line_start: 1, rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 }, image: ".smart/tmp/crops/a.png" }, "Nút này rõ chưa?");
    expect(p).toContain("x=10%, y=20%, rộng 30%, cao 25%");
    expect(p).toContain(".smart/tmp/crops/a.png");
    expect(p).not.toContain("Toàn văn tài liệu");
    expect(p).toContain("Không sửa file ảnh");
    const h = askPrompt("docs/ui/login.html", "<button>Đi</button>", { line_start: 1, rect: { x: 0, y: 0, w: 1, h: 0.5 }, quote: "<button>Đi</button>" }, "?");
    expect(h).toContain("```html\n<button>Đi</button>\n```");
    expect(h).toContain("propose_doc_edit");
  });
});

describe("templates: user scope, repo override, docs and reports", () => {
  it("CRUD in ~/.smart/templates with workspace > user > builtin precedence", () => {
    const root = makeWorkspace({});
    const user = mkdtempSync(join(tmpdir(), "smart-user-"));
    const store = new TemplateStore(root, user);
    expect(store.list("reports").map((t) => [t.id, t.scope])).toEqual([["reports/incident", "builtin"], ["reports/review", "builtin"], ["reports/weekly", "builtin"]]);
    const f = store.save("reports/weekly", "# Tuần {{title}} ({{date}})\n");
    expect(f).toBe(join(user, "templates", "reports", "weekly.md"));
    expect(store.list().find((t) => t.id === "reports/weekly")).toMatchObject({ scope: "user", shadows: ["builtin"] });
    store.save("reports/okr", "# OKR {{title}}\n", { ext: "md" });
    store.save("reports/weekly", "# Repo {{title}}\n", { scope: "workspace" });
    expect(store.get("reports/weekly")!.body).toBe("# Repo {{title}}\n");
    expect(store.get("reports/weekly", "user")!.body).toContain("Tuần");
    expect(store.get("reports/weekly", "builtin")!.body).toContain("Kế hoạch tuần tới");
    expect(() => store.save("../x", "a")).toThrow(/không hợp lệ/);
    expect(() => store.remove("reports/incident")).toThrow(/có sẵn/);
    store.remove("reports/weekly", "workspace");
    expect(store.get("reports/weekly")!.info.scope).toBe("user");
    store.remove("reports/weekly");
    expect(store.get("reports/weekly")!.info.scope).toBe("builtin");

    const r = createReport(root, "okr", "Quý 1", { userDir: user });
    expect(r.rel).toMatch(/^docs\/reports\/\d{4}-\d\d-\d\d-quy-1\.md$/);
    expect(readFileSync(r.path, "utf8")).toBe("# OKR Quý 1\n");
    expect(() => createReport(root, "khong-co", "x", { userDir: user })).toThrow(/Chưa có template/);
  });

  it("creates docs per type; ADRs are numbered; user template overrides built-in", () => {
    const root = makeWorkspace({});
    const user = mkdtempSync(join(tmpdir(), "smart-user-"));
    const d = createDoc(root, "system-design", "Đặt hàng", { userDir: user, owner: "team-a" });
    expect(d.rel).toBe("docs/design/dat-hang.md");
    expect(readFileSync(d.path, "utf8")).toContain("owner: team-a");
    expect(() => createDoc(root, "system-design", "Đặt hàng", { userDir: user })).toThrow(/Đã có/);
    expect(createDoc(root, "idp", "Orders API", { userDir: user }).rel).toBe("docs/idp/orders-api.openapi.yaml");
    expect(createDoc(root, "adr", "Dùng Postgres", { userDir: user }).rel).toBe("docs/adr/0001-dung-postgres.md");
    expect(createDoc(root, "adr", "Dùng Kafka", { userDir: user }).rel).toBe("docs/adr/0002-dung-kafka.md");
    new TemplateStore(root, user).save("docs/sequence", "%% {{title}} (mẫu riêng)\nsequenceDiagram\n");
    expect(readFileSync(createDoc(root, "sequence", "Thanh toán", { userDir: user }).path, "utf8")).toBe("%% Thanh toán (mẫu riêng)\nsequenceDiagram\n");
    expect(() => createDoc(root, "khac", "x")).toThrow(/Không có loại/);
  });
});

const OPENAPI_V1 = `openapi: 3.0.3
info: { title: Orders, version: 1.0.0 }
paths:
  /orders/{id}:
    get:
      operationId: getOrder
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema: { $ref: "#/components/schemas/Order" }
  /orders:
    post:
      operationId: createOrder
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties: { sku: { type: string }, qty: { type: integer } }
              required: [sku]
      responses:
        "201": { description: Created }
components:
  schemas:
    Order:
      type: object
      properties:
        id: { type: string }
        total: { type: number }
        status: { type: string, enum: [new, paid] }
`;

describe("IDP spec checks and breaking changes (§4.7)", () => {
  it("checks OpenAPI structure", () => {
    expect(checkSpec("docs/idp/orders.openapi.yaml", OPENAPI_V1)).toEqual([]);
    const bad = `openapi: 3.0.3
info: { version: 1 }
paths:
  /users/{id}:
    get:
      operationId: dup
      responses: { "200": { description: OK, content: { application/json: { schema: { $ref: "#/components/schemas/Nope" } } } } }
  /x:
    get:
      operationId: dup
`;
    const msgs = checkSpec("docs/idp/u.openapi.yaml", bad).map((i) => i.message);
    expect(msgs).toEqual(expect.arrayContaining([
      "Thiếu `info.title`.",
      "Không tìm thấy $ref #/components/schemas/Nope.",
      "GET /users/{id}: tham số path {id} chưa khai báo trong `parameters`.",
      "GET /x: thiếu `responses`.",
      'operationId "dup" trùng giữa GET /users/{id} và GET /x.',
    ]));
    expect(checkSpec("docs/idp/u.openapi.yaml", "a: [")[0]!.message).toMatch(/^YAML lỗi/);
    expect(checkSpec("README.md", "# x")).toEqual([]);
  });

  it("finds breaking changes between two OpenAPI versions", () => {
    const v2 = OPENAPI_V1
      .replace("        total: { type: number }\n", "")
      .replace("status: { type: string, enum: [new, paid] }", "status: { type: string, enum: [new, paid, refunded] }\n        id2: { type: string }")
      .replace("required: [sku]", "required: [sku, qty]")
      .replace("        - { name: id, in: path, required: true, schema: { type: string } }", "        - { name: id, in: path, required: true, schema: { type: integer } }\n        - { name: expand, in: query, required: true, schema: { type: string } }");
    const msgs = breakingChanges("docs/idp/orders.openapi.yaml", OPENAPI_V1, v2).map((i) => i.message);
    expect(msgs).toEqual(expect.arrayContaining([
      'GET /orders/{id}: tham số query "expand" mới và bắt buộc.',
      "GET /orders/{id} path.id: đổi kiểu string → integer.",
      'GET /orders/{id} 200: bỏ trường "total" khỏi phản hồi.',
      "GET /orders/{id} 200.status: thêm giá trị enum refunded (client cũ có thể không xử lý).",
      'POST /orders body: trường "qty" thành bắt buộc.',
    ]));
    expect(breakingChanges("docs/idp/orders.openapi.yaml", OPENAPI_V1, OPENAPI_V1)).toEqual([]);
    const removed = breakingChanges("docs/idp/orders.openapi.yaml", OPENAPI_V1, OPENAPI_V1.replace(/  \/orders:\n[\s\S]*?(?=components:)/, ""));
    expect(removed.map((i) => i.message)).toContain("Bỏ path /orders.");
  });

  it("AsyncAPI and protobuf", () => {
    const a1 = `asyncapi: 2.6.0
info: { title: Events, version: 1.0.0 }
channels:
  order.paid:
    subscribe:
      message:
        payload: { type: object, properties: { orderId: { type: string }, amount: { type: number } } }
  order.cancelled:
    subscribe: { message: { payload: { type: object } } }
`;
    const a2 = a1.replace(", amount: { type: number }", "").replace(/  order\.cancelled:[\s\S]*$/, "");
    expect(checkSpec("e.asyncapi.yaml", a1)).toEqual([]);
    expect(breakingChanges("e.asyncapi.yaml", a1, a2).map((i) => i.message)).toEqual(expect.arrayContaining(["Bỏ channel order.cancelled.", 'order.paid subscribe: bỏ trường "amount" khỏi phản hồi.']));

    const p1 = `syntax = "proto3";
message Order {
  string id = 1;
  int64 total = 2;
  string note = 3;
}
service Orders { rpc Get(GetReq) returns (Order); rpc Cancel(GetReq) returns (Order); }
`;
    const p2 = p1.replace("int64 total = 2;", "string total = 2;").replace("  string note = 3;\n", "").replace(" rpc Cancel(GetReq) returns (Order);", "");
    expect(breakingChanges("o.proto", p1, p2).map((i) => i.message)).toEqual([
      "Bỏ rpc Orders.Cancel.",
      "Order: field 2 đổi kiểu int64 → string.",
      'Order: bỏ field "note" = 3 mà không reserved số này.',
    ]);
    expect(breakingChanges("o.proto", p1, p1.replace("  string note = 3;\n", "  reserved 3;\n"))).toEqual([]);
    expect(checkSpec("o.proto", p1.replace("string note = 3", "string note = 2"))[0]!.message).toMatch(/số field 2 dùng cho cả/);
  });
});

describe("related docs for CodeLens", () => {
  it("indexes knowledge applies_to and design doc related globs", () => {
    const root = makeWorkspace({ "knowledge/architecture/auth.md": KB_AUTH });
    write(root, { "docs/design/pay.md": DESIGN });
    const reg = new Registry(root, { userDir: null }).load();
    const idx = relatedIndex(root, reg);
    expect(idx.map((e) => [e.kind, e.id, e.globs])).toEqual([
      ["knowledge", "knowledge:workspace/architecture/auth", ["src/auth/**"]],
      ["doc", "docs/design/pay.md", ["src/payments/**"]],
    ]);
    expect(relatedFor(idx, "src/auth/login.ts").map((e) => e.title)).toEqual(["Cơ chế xác thực"]);
    expect(relatedFor(idx, "src/payments/charge.ts").map((e) => e.title)).toEqual(["Thanh toán"]);
    expect(relatedFor(idx, "src/other.ts")).toEqual([]);
  });
});

describe("workflow builder model (playbooks)", () => {
  it("round-trips the §4.4 format and validates references", () => {
    const text = readFileSync(join(__dirname, "../../../examples/.smart/playbooks/feature-delivery.md"), "utf8");
    const { model, diagnostics } = readPlaybookModel(text);
    expect(diagnostics).toEqual([]);
    expect(model.steps.map((s) => s.id)).toEqual(["analyze", "design", "implement", "test", "review"]);
    expect(validatePlaybookModel(model, ["analyst", "architect", "coder", "reviewer"])).toEqual([]);
    const again = readPlaybookModel(serializePlaybook(model)).model;
    expect(again).toEqual(model);

    const bad: PlaybookModel = {
      id: "x y",
      description: "",
      inputs: {},
      context: "",
      steps: [
        { id: "a", config: { agent: "ghost" }, prompt: "Dùng {{steps.b.summary}} và {{inputs.ticket}}" },
        { id: "a", config: { agent: "coder", checkpoint: "maybe" as "approve" }, prompt: "" },
      ],
    };
    expect(validatePlaybookModel(bad, ["coder"])).toEqual(expect.arrayContaining([
      "Id quy trình chỉ gồm chữ, số, - và _.",
      "Thiếu mô tả.",
      'Bước 1 "a": không có agent "ghost".',
      'Bước 1 "a": tham chiếu bước không tồn tại "b".',
      'Bước 1 "a": chưa khai báo input "ticket".',
      'Bước 2 "a": trùng id.',
    ]));
    expect(existsSync).toBeDefined();
  });
});

describe("Archify diagrams and doc-create proposals", () => {
  const SEQ = JSON.stringify({
    schema_version: 1,
    diagram_type: "sequence",
    meta: { title: "Thanh toán", output: "docs/diagrams/pay.archify.html" },
    participants: [{ id: "api", type: "backend", label: "API" }, { id: "pg", type: "database", label: "Postgres" }],
    messages: [
      { id: "q", from: "api", to: "pg", y: 160, label: "SELECT … FOR UPDATE" },
      { id: "r", from: "pg", to: "api", y: 190, label: "row", variant: "return" },
    ],
  }, null, 2);

  it("lists .archify.json docs with their title and maps messages to lines", () => {
    const root = makeWorkspace({});
    write(root, { "docs/diagrams/pay.archify.json": SEQ });
    expect(listDesignDocs(root)).toMatchObject([{ type: "sequence", rel: "docs/diagrams/pay.archify.json", title: "Thanh toán" }]);
    const msgs = diagramMessages("docs/diagrams/pay.archify.json", SEQ);
    expect(msgs.map((m) => [m.index, m.from, m.to, m.arrow, m.text])).toEqual([[0, "api", "pg", "->>", "SELECT … FOR UPDATE"], [1, "pg", "api", "-->>", "row"]]);
    expect(SEQ.split("\n")[msgs[1]!.line - 1]).toContain('"r"');
    expect(diagramMessages("x.archify.json", "{bad")).toEqual([]);
  });

  it("proposes a new doc, refuses existing/outside/invalid ones, writes on accept", () => {
    const root = makeWorkspace({});
    write(root, { "docs/diagrams/old.mmd": "sequenceDiagram\n" });
    const store = new ProposalStore(root);
    const allowed = (rel: string) => docTypeOf(rel) !== undefined;
    expect(() => store.proposeDocCreate({ path: "docs/diagrams/old.mmd", content: "x", allowed })).toThrow(/Đã có/);
    expect(() => store.proposeDocCreate({ path: "src/a.ts", content: "x", allowed })).toThrow(/không khớp loại tài liệu/);
    expect(() => store.proposeDocCreate({ path: "../x.md", content: "x" })).toThrow(/ngoài workspace/);
    expect(() => store.proposeDocCreate({ path: "docs/diagrams/a.archify.json", content: "{", allowed })).toThrow(/JSON lỗi/);
    const p = store.proposeDocCreate({ path: "docs/diagrams/pay.archify.json", content: SEQ, allowed, agent: "architect" });
    expect(store.preview(p.id)).toMatchObject({ before: "", after: SEQ });
    store.accept(p.id);
    expect(readFileSync(join(root, "docs/diagrams/pay.archify.json"), "utf8")).toBe(SEQ);
    expect(shortTitle("Message này có đúng quy ước TTL phiên của dự án không? Nếu không, hãy đề xuất sửa.")).toBe("Message này có đúng quy ước TTL phiên của dự án không");
    expect(shortTitle("a ".repeat(60)).endsWith("…")).toBe(true);
  });
});
