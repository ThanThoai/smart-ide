#!/usr/bin/env node
// Stand-in for `claude`: headless prints stream-json, terminal echoes stdin lines.
import { writeFileSync, appendFileSync, existsSync } from "node:fs";
const argv = process.argv.slice(2);
const flag = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const sid = flag("--session-id") ?? flag("--resume") ?? "none";
appendFileSync(process.env.FAKE_LOG ?? "/dev/null", JSON.stringify({ argv, cwd: process.cwd() }) + "\n");
if (argv.includes("-p")) {
  const prompt = argv[0];
  if (process.env.FAKE_FAIL_ONCE && !existsSync(process.env.FAKE_FAIL_ONCE)) {
    writeFileSync(process.env.FAKE_FAIL_ONCE, "failed once");
    process.stderr.write("fake: lỗi giả lập\n");
    process.exit(3);
  }
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  out({ type: "system", subtype: "init", session_id: sid });
  const step = /bước (\S+)/.exec(prompt)?.[1];
  const json = /set_output/.test(prompt) ? "\n```json\n" + JSON.stringify({ summary: `tóm tắt của ${step}`, affected_modules: ["src/auth"] }) + "\n```" : "";
  out({ type: "assistant", message: { content: [{ type: "text", text: `ok: ${prompt.split("\n").slice(0, 3).join(" / ")}${json}` }, { type: "tool_use", id: "t1", name: "Write", input: { file_path: "fake.txt" } }] } });
  writeFileSync("fake.txt", `${prompt}\n`);
  out({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 } });
} else {
  process.stdout.write(`FAKE READY ${sid}\r\n`);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    const text = d.replace(/\x1b\[20[01]~/g, "");
    process.stdout.write(`got: ${JSON.stringify(text)}\r\n`);
    if (text.includes("quit")) process.exit(0);
    if (text.trim()) writeFileSync("typed.txt", text);
  });
}
