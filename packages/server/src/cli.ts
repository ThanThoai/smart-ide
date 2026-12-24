import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  evaluateRetrieval,
  findWorkspaceRoot,
  loadRetrievalCases,
  SessionStore,
  SmartWorkspace,
  type Diagnostic,
  type ResourceType,
} from "@smart-ide/core";
import { createMcpServer } from "./mcp.js";
import { sessionCommand } from "./sessions.js";
import { agentEvalCommand, WORKFLOW_COMMANDS, workflowCommand } from "./workflows.js";

const SESSION_COMMANDS = new Set(["new", "ls", "start", "attach", "send", "review", "done", "notify"]);

const HELP = `smartd / smart — lõi Smart IDE

Dùng: smart <lệnh> [tùy chọn]

  index [--rebuild]                 Index lại .smart/ (tăng dần; --rebuild để làm lại từ đầu)
  search <truy vấn>                 Tìm trong nguồn tri thức, kèm citation
      -k <n>  --type <t>  --tag <t>  --file <path>  --agent <id>  --json
  kb search <truy vấn>              Như search
  validate                          Kiểm tra frontmatter, playbook, tham chiếu
  context [--agent <id>]            In khối auto-inject cho prompt đọc từ stdin
                                    (text, hoặc JSON {"prompt": ...} của hook UserPromptSubmit)
  mcp [--agent <id>]                Chạy MCP server qua stdio
  eval [-k <n>] [--json] [--min-recall x] [--min-mrr y]
                                    Đo recall@k và MRR theo .smart/evals/retrieval.yaml (dưới ngưỡng → exit 1)
  eval agents [--only <x>] [--cli <c>] [--model <m>] [--json]
                                    Chạy kịch bản .smart/evals/agents/*.yaml (§11)
  list [--type <t>] [--json]        Liệt kê agent, skill, playbook, knowledge

Session (§7.4, §7.5):
  new --agent <id> [prompt]         Tạo session + worktree, mở CLI trong terminal (Ctrl-\\ để tách)
      --cli claude-code|codex|antigravity|<cli_adapters>  --headless  --isolation worktree|none  --model <m>
      --title <t>  --no-attach  --json
  ls [--all] [--json]               Danh sách session theo trạng thái
  start <session>                   Bảo đảm session có terminal đang chạy (không gắn vào)
  attach <session>                  Gắn lại vào terminal (resume CLI nếu tiến trình đã dừng)
  send <session> <nội dung>         Gửi tiếp cho agent
  review <session> [--stat|--json]  Xem diff so với nhánh gốc
      --send "<bình luận>" ...      Gửi bình luận review lại cho agent
  done <session> [--merge|--pr|--discard] [-m <message>]
                                    Kết thúc (mặc định: PR nếu có remote, không thì merge)
  notify --session <id> --state idle|blocked|running   (hook của CLI gọi)
  daemon [run|start|stop|status|socket]    Tiến trình giữ PTY của các session

Playbook (§8):
  playbook run <id> --input khóa=giá-trị …   Chạy đến checkpoint, xong, hoặc lỗi
  playbook runs | show <run>                 Danh sách / chi tiết lần chạy
  playbook approve <run> [--set k=v] [--note …] · reject <run> · resume <run>

Tài liệu (§4.7) và đề xuất (§6.4):
  docs [--json]                              Tài liệu thiết kế theo design_docs.types
  doc messages <file.mmd>                    Message của sequence diagram, kèm dòng nguồn
  doc ask <file> --line N [--line-end M] --agent <id> <câu hỏi>
  doc threads <file>
  proposals [--state open|accepted|rejected] [--kind doc|knowledge]
  proposal show|accept|reject <id>

Bộ nguồn (§4.6):
  sources [--json]                           Bộ nguồn, trạng thái đồng bộ, số tài liệu
  sources sync [tên] [--due]                 Đồng bộ bộ nguồn git (--due: theo lịch sync)

Tùy chọn chung:
  --root <dir>   thư mục workspace (mặc định: thư mục gần nhất có .smart/)
  --no-user      bỏ qua phạm vi người dùng ~/.smart
`;

/** Parse a numeric flag; a typo such as `0,9` must be an error, never a silently disabled check. */
function numFlag(name: string, raw: string | undefined, o: { int?: boolean; min?: number; max?: number } = {}): number | undefined {
  if (raw === undefined) return undefined;
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(n) || (o.int && !Number.isInteger(n)) || (o.min !== undefined && n < o.min) || (o.max !== undefined && n > o.max)) {
    throw new Error(`Giá trị không hợp lệ cho ${name}: "${raw}".`);
  }
  return n;
}

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseCli(argv);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  const { values, positionals, k, minRecall, minMrr } = parsed;
  return run(values, positionals, k, minRecall, minMrr);
}

function parseCli(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: "string" },
      "no-user": { type: "boolean" },
      rebuild: { type: "boolean" },
      k: { type: "string", short: "k" },
      type: { type: "string", multiple: true },
      tag: { type: "string", multiple: true },
      file: { type: "string", multiple: true },
      agent: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      cli: { type: "string" },
      headless: { type: "boolean" },
      isolation: { type: "string" },
      model: { type: "string" },
      title: { type: "string" },
      "no-attach": { type: "boolean" },
      all: { type: "boolean" },
      stat: { type: "boolean" },
      send: { type: "string", multiple: true },
      merge: { type: "boolean" },
      pr: { type: "boolean" },
      discard: { type: "boolean" },
      message: { type: "string", short: "m" },
      session: { type: "string" },
      state: { type: "string" },
      input: { type: "string", multiple: true },
      set: { type: "string", multiple: true },
      note: { type: "string" },
      line: { type: "string" },
      "line-end": { type: "string" },
      kind: { type: "string" },
      due: { type: "boolean" },
      only: { type: "string" },
      "min-recall": { type: "string" },
      "min-mrr": { type: "string" },
    },
  });
  return {
    values,
    positionals,
    k: numFlag("-k", values.k, { int: true, min: 1 }),
    minRecall: numFlag("--min-recall", values["min-recall"], { min: 0, max: 1 }),
    minMrr: numFlag("--min-mrr", values["min-mrr"], { min: 0, max: 1 }),
  };
}

type Cli = ReturnType<typeof parseCli>;

async function run(values: Cli["values"], positionals: string[], k: number | undefined, minRecall: number | undefined, minMrr: number | undefined): Promise<number> {
  let [cmd, ...rest] = positionals;
  if (cmd === "kb" && rest[0] === "search") [cmd, ...rest] = rest;
  if (!cmd || values.help || cmd === "help") {
    process.stdout.write(HELP);
    return 0;
  }

  let stdinText: string | undefined;
  let hookCwd: string | undefined;
  if (cmd === "context") {
    stdinText = readFileSync(0, "utf8");
    try {
      const j = JSON.parse(stdinText) as { prompt?: string; cwd?: string };
      if (typeof j.prompt === "string") {
        stdinText = j.prompt;
        hookCwd = j.cwd;
      }
    } catch {
      /* plain text prompt */
    }
  }

  if (cmd === "daemon") return sessionCommand(cmd, rest, { root: "" });
  const root = values.root ?? process.env.SMART_ROOT ?? findWorkspaceRoot(hookCwd ?? process.cwd());
  if (!root) {
    // Outside a Smart workspace the hooks must stay silent.
    if (cmd === "context" || cmd === "notify") return 0;
    process.stderr.write("Không tìm thấy thư mục .smart/ (dùng --root <dir>).\n");
    return 2;
  }
  if (SESSION_COMMANDS.has(cmd)) {
    try {
      return await sessionCommand(cmd, rest, {
        root: resolve(root),
        noUser: values["no-user"],
        agent: values.agent,
        cli: values.cli,
        headless: values.headless,
        isolation: values.isolation,
        model: values.model,
        title: values.title,
        noAttach: values["no-attach"],
        json: values.json,
        all: values.all,
        stat: values.stat,
        send: values.send,
        merge: values.merge,
        pr: values.pr,
        discard: values.discard,
        message: values.message,
        session: values.session,
        state: values.state,
      });
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      return 1;
    }
  }
  if (WORKFLOW_COMMANDS.has(cmd) || (cmd === "eval" && rest[0] === "agents")) {
    const wv = {
      root: resolve(root), noUser: values["no-user"], json: values.json, agent: values.agent, input: values.input, set: values.set, note: values.note,
      line: values.line, lineEnd: values["line-end"], state: values.state, kind: values.kind, due: values.due, only: values.only, cli: values.cli, model: values.model,
    };
    try {
      return cmd === "eval" ? await agentEvalCommand(wv) : await workflowCommand(cmd, rest, wv);
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      return 1;
    }
  }
  if (cmd === "context" && values.session) {
    try {
      const store = new SessionStore(resolve(root));
      store.update(values.session, { state: "running" });
      store.appendEvent(values.session, { type: "status", state: "running" });
    } catch {
      /* not a session of this workspace */
    }
  }
  const ws = SmartWorkspace.open(root, { userDir: values["no-user"] ? null : undefined });

  try {
    switch (cmd) {
      case "index": {
        const s = values.rebuild ? ws.refresh({ rebuild: true }) : ws.lastSync!;
        const counts = ws.store.counts();
        console.log(`index: ${ws.store.path}`);
        console.log(`  +${s.added} ~${s.updated} -${s.removed} =${s.unchanged} · ${s.chunks} chunk mới`);
        console.log(`  ${Object.entries(counts).map(([t, n]) => `${t}: ${n}`).join(" · ") || "(trống)"}`);
        printDiagnostics(ws.diagnostics, root, ["error", "warning"]);
        return 0;
      }
      case "search": {
        const query = rest.join(" ").trim();
        if (!query) {
          process.stderr.write("Thiếu truy vấn.\n");
          return 2;
        }
        const base = values.agent ? ws.agentFilter(values.agent, "search") : {};
        const results = ws.search(query, {
          ...base,
          k,
          types: values.type as ResourceType[] | undefined,
          tags: values.tag ?? base.tags,
          activeFiles: values.file,
        });
        if (values.json) {
          console.log(JSON.stringify(results, null, 2));
          return 0;
        }
        if (!results.length) console.log("Không có kết quả.");
        results.forEach((r, i) => {
          console.log(`${i + 1}. ${r.citation}  ${r.score.toFixed(4)}  ${r.source}${r.status !== "current" ? `  (${r.status})` : ""}`);
          console.log(`   ${r.heading_path}`);
          console.log(`   ${relative(root, r.path)}:${r.start_line}-${r.end_line}`);
          console.log(`   ${snippet(r.text)}`);
        });
        return 0;
      }
      case "validate": {
        const n = printDiagnostics(ws.diagnostics, root, ["error", "warning", "info"]);
        const errors = ws.diagnostics.filter((d) => d.severity === "error").length;
        console.log(n ? `${errors} lỗi, ${n - errors} cảnh báo/thông tin.` : "Không có lỗi.");
        return errors ? 1 : 0;
      }
      case "context": {
        const block = ws.autoInject(stdinText ?? "", { agentId: values.agent, activeFiles: values.file });
        if (block) process.stdout.write(block + "\n");
        return 0;
      }
      case "mcp": {
        const server = createMcpServer(ws, { agentId: values.agent, sessionId: values.session });
        await server.connect(new StdioServerTransport());
        await new Promise<void>((resolveClose) => {
          server.server.onclose = () => resolveClose();
        });
        return 0;
      }
      case "eval": {
        const report = evaluateRetrieval(ws, loadRetrievalCases(root), k ?? 5);
        if (values.json) console.log(JSON.stringify(report, null, 2));
        else {
          for (const c of report.cases) console.log(`${c.hit_rank ? `#${c.hit_rank}` : "✗ "}\t${c.recall.toFixed(2)}\t${c.query}`);
          console.log(`\nrecall@${report.k}: ${report.recall_at_k}   MRR: ${report.mrr}   (${report.cases.length} truy vấn)`);
        }
        // CI gate (§11): fail when retrieval quality drops below the thresholds.
        if ((minRecall !== undefined && report.recall_at_k < minRecall) || (minMrr !== undefined && report.mrr < minMrr)) {
          process.stderr.write(`Chất lượng truy xuất dưới ngưỡng (recall@${report.k} ≥ ${minRecall ?? "-"}, MRR ≥ ${minMrr ?? "-"}).\n`);
          return 1;
        }
        return 0;
      }
      case "list": {
        const types = (values.type ?? ["agent", "skill", "playbook", "knowledge"]) as ResourceType[];
        const items = types.flatMap((t) =>
          ws.registry.list(t).map((r) => ({
            type: r.type, id: r.id, fullId: r.fullId, scope: r.scope, source: r.source, title: r.title, tags: r.tags, path: r.path,
            description: typeof r.frontmatter.description === "string" ? r.frontmatter.description : undefined,
            ...(r.type === "agent" ? { runtime: r.frontmatter.runtime ?? null } : {}),
            ...(r.type === "knowledge" ? { status: r.frontmatter.status ?? "current" } : {}),
            ...(r.type === "playbook" ? { inputs: r.frontmatter.inputs ?? {} } : {}),
          })),
        );
        if (values.json) console.log(JSON.stringify(items, null, 2));
        else for (const i of items) console.log(`${i.type.padEnd(9)} ${i.fullId.padEnd(44)} ${i.title}`);
        return 0;
      }
      default:
        process.stderr.write(`Lệnh không hợp lệ: ${cmd}\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 1;
  } finally {
    if (cmd !== "mcp") ws.close();
  }
}

function snippet(t: string, n = 180): string {
  const one = t.replace(/^#+\s.*$/m, "").replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

function printDiagnostics(ds: Diagnostic[], root: string, severities: Diagnostic["severity"][]): number {
  const shown = ds.filter((d) => severities.includes(d.severity));
  for (const d of shown) console.log(`  ${d.severity.padEnd(7)} ${relative(root, d.path)}${d.line ? `:${d.line}` : ""}  ${d.message}`);
  return shown.length;
}
