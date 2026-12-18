#!/usr/bin/env node
// Stand-in for `codex exec --json`: emits Codex JSONL and changes a file in the cwd.
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG ?? "/dev/null", JSON.stringify({ cli: "codex", argv, cwd: process.cwd() }) + "\n");
const prompt = argv[argv.indexOf("--") + 1] ?? "";
const step = /bước (\S+)/.exec(prompt)?.[1] ?? "x";
const resumeAt = argv.indexOf("resume");
const thread = resumeAt >= 0 ? argv[resumeAt + 1] : `th_${step}`;
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
out({ type: "thread.started", thread_id: thread });
appendFileSync("codex-work.txt", `${step}\n`);
out({ type: "item.completed", item: { id: "i1", type: "file_change", changes: [{ path: "codex-work.txt", kind: "update" }] } });
out({ type: "item.completed", item: { id: "i2", type: "agent_message", text: `codex xong bước ${step}` } });
out({ type: "turn.completed", usage: { input_tokens: 7, cached_input_tokens: 0, output_tokens: 3 } });
