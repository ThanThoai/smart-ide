#!/usr/bin/env node
// Stand-in for `claude -p` that answers in Smart's answer formats: the first turn narrates and
// drops a required heading, the repair turn ("chưa đúng định dạng") answers correctly.
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
const flag = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const sid = flag("--session-id") ?? flag("--resume") ?? "none";
const prompt = argv[0] ?? "";
appendFileSync(process.env.FAKE_LOG ?? "/dev/null", JSON.stringify({ prompt }) + "\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const say = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
out({ type: "system", subtype: "init", session_id: sid });
const mode = process.env.FAKE_ANSWER ?? "repair";
if (/chưa đúng định dạng/.test(prompt)) {
  say("## Trả lời\nCó, TTL là 30 phút.\n\n## Căn cứ\n- docs/design/auth.md dòng 12\n\n## Đề xuất\n- Ghi TTL vào ADR.");
} else if (mode === "good") {
  say("Tôi sẽ đọc tài liệu trước.");
  say("## Trả lời\nCó, TTL là 30 phút.\n\n## Căn cứ\n- [kb:auth#ttl]");
} else {
  say("Tôi sẽ đọc tài liệu trước.");
  say("## Trả lời\nCó, TTL là 30 phút, theo cấu hình hiện tại.");
}
out({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5 } });
