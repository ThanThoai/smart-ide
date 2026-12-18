import { describe, expect, it } from "vitest";
import { chunkMarkdown, foldDiacritics, parseFrontmatter, parsePlaybookBody, redactSecrets, slugify } from "../src/index.js";

describe("frontmatter", () => {
  it("splits yaml and body with body start line", () => {
    const r = parseFrontmatter("---\na: 1\n---\n# T\nx\n");
    expect(r.data).toEqual({ a: 1 });
    expect(r.body.startsWith("# T")).toBe(true);
    expect(r.bodyStartLine).toBe(4);
  });
  it("reports invalid yaml (unquoted colon)", () => {
    expect(parseFrontmatter("---\ndescription: a: b\n---\n").error).toMatch(/YAML/);
  });
  it("returns whole text when there is no frontmatter", () => {
    expect(parseFrontmatter("# hi").body).toBe("# hi");
  });
});

describe("text", () => {
  it("folds Vietnamese including đ", () => {
    expect(foldDiacritics("Đăng nhập đúng")).toBe("Dang nhap dung");
    expect(slugify("Luồng đăng nhập")).toBe("luong-dang-nhap");
  });
});

describe("playbook body (§4.4 format)", () => {
  const body = [
    "Bối cảnh chung.",
    "",
    "## analyze",
    "```yaml",
    "agent: analyst",
    "outputs: [summary]",
    "```",
    "Phân tích {{inputs.ticket}}.",
    "",
    "## design",
    "```yaml",
    "agent: architect",
    "checkpoint: approve",
    "```",
    "Đề xuất thiết kế.",
    "```md",
    "## not a step (inside fence)",
    "```",
  ].join("\n");

  it("parses steps, config and prompt", () => {
    const r = parsePlaybookBody(body, "p.md");
    expect(r.diagnostics).toEqual([]);
    expect(r.context).toBe("Bối cảnh chung.");
    expect(r.steps.map((s) => s.id)).toEqual(["analyze", "design"]);
    expect(r.steps[0]!.config).toEqual({ agent: "analyst", outputs: ["summary"] });
    expect(r.steps[0]!.prompt).toBe("Phân tích {{inputs.ticket}}.");
    expect(r.steps[1]!.config.checkpoint).toBe("approve");
  });

  it("flags missing yaml block, unknown fields and duplicates", () => {
    const bad = "## a\nchỉ có prompt\n\n## b\n```yaml\nagent: x\nfoo: 1\n```\n\n## b\n```yaml\nagent: y\n```\n";
    const r = parsePlaybookBody(bad, "p.md");
    const msgs = r.diagnostics.map((d) => d.message).join("\n");
    expect(msgs).toMatch(/"a": thiếu khối/);
    expect(msgs).toMatch(/"b": .*foo|"b":.*Unrecognized/);
    expect(msgs).toMatch(/trùng id/);
  });
});

describe("chunker", () => {
  it("chunks by heading with heading path and line numbers", () => {
    const c = chunkMarkdown("# Doc\nintro\n\n## A\naaa\n\n### A1\nbbb\n## B\nccc", "Doc", 10);
    expect(c.map((x) => x.headingPath)).toEqual(["Doc", "Doc > A", "Doc > A > A1", "Doc > B"]);
    expect(c[1]!.startLine).toBe(13);
    expect(c[1]!.heading).toBe("A");
  });

  it("splits long sections with one-sentence overlap", () => {
    const para = (i: number) => `Đoạn ${i} ` + "chữ ".repeat(120) + `Câu cuối ${i}.`;
    const body = "## Dài\n" + Array.from({ length: 8 }, (_, i) => para(i)).join("\n\n");
    const c = chunkMarkdown(body, "T", 1, { maxTokens: 400 });
    expect(c.length).toBeGreaterThan(1);
    expect(c[1]!.text).toContain("Câu cuối");
    expect(c.every((x) => x.headingPath === "T > Dài")).toBe(true);
  });

  it("ignores headings inside code fences", () => {
    const c = chunkMarkdown("## A\n```\n## not heading\n```\n", "T");
    expect(c).toHaveLength(1);
  });
});

describe("secrets", () => {
  it("redacts keys and assignments", () => {
    const r = redactSecrets("key AKIAABCDEFGHIJKLMNOP and password = hunter2hunter2hunter2 ok");
    expect(r.text).not.toContain("AKIA");
    expect(r.text).toContain("password = [REDACTED]");
    expect(r.found).toEqual(expect.arrayContaining(["AWS access key", "secret assignment"]));
  });
  it("leaves normal text alone", () => {
    expect(redactSecrets("TTL 15 phút").found).toEqual([]);
  });
});
