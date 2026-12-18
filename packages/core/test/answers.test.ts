import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  answerFormatFor,
  answerInstructions,
  askPrompt,
  checkAnswer,
  conclusionOf,
  loadAnswerFormat,
  parseAnswerFormat,
  runFormatted,
  sectionOf,
  SessionManager,
  TemplateStore,
  trimToFormat,
  type ThreadEntry,
} from "../src/index.js";

const EXAMPLES = fileURLToPath(new URL("../../../examples", import.meta.url));
const FAKE = fileURLToPath(new URL("./fixtures/fake-answer.mjs", import.meta.url));

describe("answer formats", () => {
  it("built-ins are templates in the answers category and can be overridden", () => {
    const root = mkdtempSync(join(tmpdir(), "smart-ans-"));
    const user = mkdtempSync(join(tmpdir(), "smart-ans-u-"));
    const store = new TemplateStore(root, user);
    const ids = store.list("answers").map((t) => t.id);
    expect(ids).toEqual(["answers/diagram", "answers/doc", "answers/handoff", "answers/plan", "answers/review", "answers/spec", "answers/ui"]);
    for (const id of ids) {
      const f = loadAnswerFormat(root, id, user);
      expect(f.sections.length).toBeGreaterThanOrEqual(2);
      expect(f.maxWords).toBeGreaterThan(0);
    }
    store.save("answers/doc", "---\nmax_words: 50\n---\n## Kết luận\nMột câu.\n## Ghi chú (nếu có)\n", { scope: "workspace" });
    const f = loadAnswerFormat(root, "doc", user);
    expect(f).toMatchObject({ id: "answers/doc", maxWords: 50, sections: [{ heading: "Kết luận", required: true }, { heading: "Ghi chú", required: false }] });
    expect(() => parseAnswerFormat("answers/x", "không có tiêu đề")).toThrow(/không có tiêu đề/);
  });

  it("picks the format from the selection and puts it in the prompt", () => {
    expect(answerFormatFor("docs/ui/login.html", { line_start: 1, rect: { x: 0, y: 0, w: 1, h: 1 } })).toBe("ui");
    expect(answerFormatFor("docs/diagrams/a.mmd", { line_start: 1 })).toBe("diagram");
    expect(answerFormatFor("docs/diagrams/a.archify.json", { line_start: 1 })).toBe("diagram");
    expect(answerFormatFor("docs/idp/orders.openapi.yaml", { line_start: 1 })).toBe("spec");
    expect(answerFormatFor("docs/design/auth.md", { line_start: 1 })).toBe("doc");
    const f = loadAnswerFormat(undefined, "doc", null);
    const p = askPrompt("docs/design/auth.md", "# Auth\n", { line_start: 1, quote: "# Auth" }, "TTL?", f);
    expect(p).toContain("mẫu answers/doc");
    expect(p).toContain("## Trả lời");
    expect(p).toContain("## Đề xuất (bỏ nếu không có)");
    expect(p).toContain("tối đa khoảng 180 từ");
    expect(answerInstructions(f)).not.toContain("{{");
  });

  it("checks headings and length, trims narration, reads sections", () => {
    const f = loadAnswerFormat(undefined, "doc", null);
    expect(checkAnswer("## Trả lời\nCó.\n\n## Căn cứ\n- dòng 3", f)).toMatchObject({ ok: true, missing: [] });
    expect(checkAnswer("**Trả lời:**\nCó.\n### căn cứ\n- x", f).ok).toBe(true);
    expect(checkAnswer("Có, TTL 30 phút.", f)).toMatchObject({ ok: false, missing: ["Trả lời", "Căn cứ"] });
    expect(checkAnswer("## Trả lời\n" + "từ ".repeat(400) + "\n## Căn cứ\n-", f)).toMatchObject({ ok: false, tooLong: true, missing: [] });
    expect(trimToFormat(["Tôi sẽ đọc file.", "Đây là câu trả lời:\n## Trả lời\nCó.\n## Căn cứ\n- x"], f)).toBe("## Trả lời\nCó.\n## Căn cứ\n- x");
    expect(trimToFormat(["không có tiêu đề"], f)).toBe("không có tiêu đề");
    expect(sectionOf("## Trả lời\nCó.\n\n## Căn cứ\n- x\n", "trả lời")).toBe("Có.");
    const t = { answer: "## Trả lời\nDùng Redis, TTL 30 phút.\n\n## Đề xuất\n- Ghi vào ADR." } as ThreadEntry;
    expect(conclusionOf(t)).toBe("Dùng Redis, TTL 30 phút.");
    expect(conclusionOf({ answer: "Đoạn đầu.\n\nĐoạn hai." } as ThreadEntry)).toBe("Đoạn đầu.");
  });
});

describe("runFormatted (fake claude)", () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  beforeAll(() => {
    const home = mkdtempSync(join(tmpdir(), "smart-ans-h-"));
    for (const [k, v] of Object.entries({ SMART_HOME: home, SMART_CLI_CLAUDE_CODE: FAKE, FAKE_LOG: join(home, "fake.log") })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    root = mkdtempSync(join(tmpdir(), "smart-ans-r-"));
    cpSync(EXAMPLES, root, { recursive: true, filter: (p) => !/[\\/]\.smart[\\/](\.index|\.runs|\.sources|proposals|threads)/.test(p) });
    mkdirSync(join(root, "docs/design"), { recursive: true });
    writeFileSync(join(root, "docs/design/x.md"), "# X\n");
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });

  it("repairs an answer that misses a required heading, once", async () => {
    const mgr = new SessionManager(root, { userDir: null, smart: ["/usr/bin/env", "smart-bin"] });
    const f = loadAnswerFormat(root, "doc", null);
    const s = mgr.create({ agent: "analyst", prompt: "q", mode: "headless", isolation: "none" });
    const r = await runFormatted(mgr, s.id, askPrompt("docs/design/x.md", "# X\n", { line_start: 1 }, "TTL?", f), f);
    expect(r.check).toMatchObject({ ok: true, repaired: true });
    expect(r.answer.startsWith("## Trả lời\nCó, TTL là 30 phút.")).toBe(true);
    expect(r.raw).toContain("Tôi sẽ đọc tài liệu trước.");
  });

  it("keeps a good answer (narration trimmed) and can skip repair", async () => {
    const mgr = new SessionManager(root, { userDir: null, smart: ["/usr/bin/env", "smart-bin"] });
    const f = loadAnswerFormat(root, "doc", null);
    process.env.FAKE_ANSWER = "good";
    const s = mgr.create({ agent: "analyst", prompt: "q", mode: "headless", isolation: "none" });
    const r = await runFormatted(mgr, s.id, "q", f);
    expect(r.check).toMatchObject({ ok: true });
    expect(r.check!.repaired).toBeUndefined();
    expect(r.answer).toBe("## Trả lời\nCó, TTL là 30 phút.\n\n## Căn cứ\n- [kb:auth#ttl]");
    delete process.env.FAKE_ANSWER;
    const s2 = mgr.create({ agent: "analyst", prompt: "q", mode: "headless", isolation: "none" });
    const r2 = await runFormatted(mgr, s2.id, "q", f, { repair: false });
    expect(r2.check).toMatchObject({ ok: false, missing: ["Căn cứ"] });
  });
});
