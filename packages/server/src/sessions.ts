/** `smart new/ls/attach/send/review/done/notify/daemon` (§7.4 "Làm việc từ terminal"). */
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, SmartWorkspace, smartHome, type FinishHow, type SessionEvent, type SessionRecord } from "@smart-ide/core";
import { StringDecoder } from "node:string_decoder";
import { attach, Daemon, DAEMON_VERSION, daemonVersion, ping, request, socketPath, type TermInfo } from "./daemon.js";

export const BIN = fileURLToPath(new URL("./bin.js", import.meta.url));
export const SMART_CMD = [process.execPath, BIN];

export interface SessionCliValues {
  root: string;
  noUser?: boolean;
  agent?: string;
  cli?: string;
  headless?: boolean;
  isolation?: string;
  model?: string;
  title?: string;
  noAttach?: boolean;
  json?: boolean;
  all?: boolean;
  stat?: boolean;
  send?: string[];
  merge?: boolean;
  pr?: boolean;
  discard?: boolean;
  message?: string;
  session?: string;
  state?: string;
}

function manager(v: SessionCliValues, withInjector = false): { mgr: SessionManager; close: () => void } {
  const userDir = v.noUser ? null : undefined;
  let ws: SmartWorkspace | undefined;
  const mgr = new SessionManager(v.root, {
    userDir,
    smart: SMART_CMD,
    injector: withInjector
      ? (prompt, agentId) => {
          ws ??= SmartWorkspace.open(v.root, { userDir });
          return ws.autoInject(prompt, { agentId });
        }
      : undefined,
  });
  return { mgr, close: () => ws?.close() };
}

export async function ensureDaemon(): Promise<void> {
  const running = await daemonVersion();
  if (running !== undefined) {
    if (running === DAEMON_VERSION) return;
    // A daemon from before an upgrade. Replace it when that costs nothing; with live terminals,
    // keep it (stopping it would kill the agents) and say how to switch.
    const { terms } = await request<{ terms: TermInfo[] }>({ op: "list" });
    if (terms.some((t) => t.alive)) {
      process.stderr.write(`[smart] smartd đang chạy là bản cũ (${running || "không rõ"}, CLI là ${DAEMON_VERSION}) và còn terminal đang chạy. Khi xong việc: smart daemon stop.\n`);
      return;
    }
    await request({ op: "shutdown" }).catch(() => {});
    for (let i = 0; i < 30 && (await ping()); i++) await new Promise((r) => setTimeout(r, 100));
  }
  const home = smartHome();
  mkdirSync(home, { recursive: true });
  const log = openSync(join(home, "smartd.log"), "a");
  const child = spawn(process.execPath, [BIN, "daemon"], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await ping()) return;
  }
  throw new Error(`Không khởi động được smartd (xem ${join(home, "smartd.log")}).`);
}

async function liveTerms(): Promise<Map<string, TermInfo>> {
  if (!(await ping())) return new Map();
  const { terms } = await request<{ terms: TermInfo[] }>({ op: "list" });
  return new Map(terms.map((t) => [t.id, t]));
}

/** Start (or resume) the session's CLI inside a daemon PTY. */
async function startTerminal(mgr: SessionManager, s: SessionRecord, prompt?: string): Promise<void> {
  await ensureDaemon();
  const cmd = mgr.terminalCommand(s, prompt);
  const cols = process.stdout.columns ?? 120;
  const rows = process.stdout.rows ?? 32;
  await request({ op: "spawn", id: s.id, root: s.root, ...cmd, cols, rows });
}

/** Wire the current TTY to a session PTY. Ctrl-\ detaches. */
async function attachTty(id: string): Promise<number> {
  const size = { cols: process.stdout.columns ?? 120, rows: process.stdout.rows ?? 32 };
  const a = await attach(id, size);
  const stdin = process.stdin;
  const raw = stdin.isTTY;
  if (raw) stdin.setRawMode(true);
  stdin.resume();
  let detached = false;
  // Chunks can end in the middle of a multi-byte character (pasted Vietnamese text, emoji).
  const decoder = new StringDecoder("utf8");
  const onInput = (buf: Buffer) => {
    if (buf.includes(0x1c)) {
      detached = true;
      a.close();
      return;
    }
    const text = decoder.write(buf);
    if (text) a.write(text);
  };
  const onResize = () => a.resize(process.stdout.columns, process.stdout.rows);
  stdin.on("data", onInput);
  process.stdout.on("resize", onResize);
  a.onData((d) => process.stdout.write(d));
  const code = await a.exited;
  stdin.off("data", onInput);
  process.stdout.off("resize", onResize);
  if (raw) stdin.setRawMode(false);
  stdin.pause();
  process.stdout.write(detached ? `\r\n[smart] Đã tách khỏi ${id}. Gắn lại: smart attach ${id}\r\n` : `\r\n[smart] CLI đã thoát (${code ?? "?"}).\r\n`);
  return 0;
}

function printEvent(e: SessionEvent) {
  switch (e.type) {
    case "text_delta":
      process.stdout.write(e.text.endsWith("\n") ? e.text : e.text + "\n");
      break;
    case "tool_call":
      process.stdout.write(`  ⚙ ${e.name} ${truncate(JSON.stringify(e.args ?? {}), 140)}\n`);
      break;
    case "usage":
      process.stdout.write(`  · ${e.input} in / ${e.output} out${e.costUsd !== undefined ? ` · $${e.costUsd.toFixed(4)}` : ""}\n`);
      break;
    case "error":
      process.stderr.write(`  ✗ ${e.message}\n`);
      break;
    case "raw":
      if (e.stream === "stderr") process.stderr.write(e.data);
      break;
  }
}

const truncate = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

const STATE_LABEL: Record<string, string> = {
  blocked: "Chờ bạn",
  running: "Đang chạy",
  review: "Cần review",
  idle: "Rảnh",
  sleeping: "Đang ngủ",
  failed: "Lỗi",
  done: "Đã xong",
};

export async function sessionCommand(cmd: string, rest: string[], v: SessionCliValues): Promise<number> {
  switch (cmd) {
    case "new": {
      if (!v.agent) throw new Error("Thiếu --agent <id>.");
      const prompt = rest.join(" ").trim() || undefined;
      if (v.headless && !prompt) throw new Error("Chế độ --headless cần prompt.");
      const { mgr, close } = manager(v, true);
      try {
        const s = mgr.create({
          agent: v.agent,
          prompt,
          title: v.title,
          cli: v.cli,
          mode: v.headless ? "headless" : undefined,
          isolation: v.isolation as "worktree" | "none" | undefined,
          model: v.model,
        });
        if (!v.json) process.stderr.write(`[smart] session ${s.id} · ${s.agent} · ${s.cli} · ${s.mode}${s.branch ? ` · ${s.branch}` : ""}\n[smart] cwd: ${s.cwd}\n`);
        if (s.mode === "headless") {
          const done = await mgr.runHeadless(s.id, prompt!, { onEvent: v.json ? (e) => console.log(JSON.stringify(e)) : printEvent });
          if (!v.json) process.stderr.write(`[smart] ${done.id}: ${STATE_LABEL[done.state] ?? done.state}\n`);
          return done.state === "failed" ? 1 : 0;
        }
        await startTerminal(mgr, s);
        if (v.json) console.log(JSON.stringify(mgr.store.get(s.id)));
        if (v.noAttach || v.json || !process.stdin.isTTY) return 0;
        return attachTty(s.id);
      } finally {
        close();
      }
    }
    case "ls": {
      const { mgr } = manager(v);
      const live = await liveTerms();
      // Reconcile with smartd: a terminal session whose PTY is gone (daemon stopped or crashed) is sleeping, not running.
      const list = mgr.store
        .list()
        .map((s) =>
          s.mode === "terminal" && s.started && (s.state === "running" || s.state === "blocked") && !live.get(s.id)?.alive
            ? mgr.store.update(s.id, { state: "sleeping" })
            : s,
        )
        .filter((s) => v.all || s.state !== "done");
      if (v.json) {
        console.log(JSON.stringify(list.map((s) => ({ ...s, terminal: live.get(s.id) ?? null })), null, 2));
        return 0;
      }
      if (!list.length) console.log("Không có session.");
      for (const s of list) {
        const t = live.get(s.id);
        const term = s.mode === "terminal" ? (t?.alive ? " ▣" : " ▢") : "";
        console.log(`${(STATE_LABEL[s.state] ?? s.state).padEnd(11)} ${s.id.padEnd(40)} ${s.agent} · ${s.cli}${term}  ${truncate(s.title, 50)}`);
      }
      return 0;
    }
    case "start": {
      // Make sure the session has a live PTY (resume if needed) without attaching; used by the extension.
      const { mgr } = manager(v);
      const s = mgr.store.resolve(need(rest[0], "session"));
      if (s.state === "done") throw new Error(`Session ${s.id} đã kết thúc.`);
      if (s.mode !== "terminal") throw new Error(`Session ${s.id} chạy headless.`);
      if (!(await liveTerms()).get(s.id)?.alive) await startTerminal(mgr, s);
      console.log(JSON.stringify({ id: s.id, socket: socketPath() }));
      return 0;
    }
    case "attach": {
      const { mgr } = manager(v);
      const s = mgr.store.resolve(need(rest[0], "session"));
      if (s.state === "done") throw new Error(`Session ${s.id} đã kết thúc.`);
      const t = (await liveTerms()).get(s.id);
      if (!t?.alive) {
        // Process gone: resume the CLI session in a fresh PTY (§7.4).
        await startTerminal(mgr, mgr.store.get(s.id)!);
      }
      return attachTty(s.id);
    }
    case "send": {
      const { mgr, close } = manager(v, true);
      try {
        const s = mgr.store.resolve(need(rest[0], "session"));
        const text = rest.slice(1).join(" ").trim();
        if (!text) throw new Error("Thiếu nội dung.");
        await deliver(mgr, s, text, v);
        return 0;
      } finally {
        close();
      }
    }
    case "review": {
      const { mgr, close } = manager(v, true);
      try {
        const s = mgr.store.resolve(need(rest[0], "session"));
        if (v.send?.length) {
          await deliver(mgr, s, SessionManager.feedbackPrompt(v.send), v);
          return 0;
        }
        if (v.json) {
          console.log(JSON.stringify({ session: s, files: mgr.changes(s.id), defaultFinish: s.state === "done" ? null : mgr.defaultFinish(s.id) }, null, 2));
          return 0;
        }
        const out = mgr.diff(s.id, { stat: v.stat });
        process.stdout.write(out || "Không có thay đổi.\n");
        return 0;
      } finally {
        close();
      }
    }
    case "done": {
      const { mgr } = manager(v);
      const s = mgr.store.resolve(need(rest[0], "session"));
      const how: FinishHow = v.merge ? "merge" : v.pr ? "pr" : v.discard ? "discard" : mgr.defaultFinish(s.id);
      if ((await liveTerms()).get(s.id)?.alive) await request({ op: "kill", id: s.id });
      const r = mgr.finish(s.id, how, { message: v.message });
      if (v.json) console.log(JSON.stringify(r));
      else console.log(`${r.id}: ${r.outcome === "merged" ? `đã merge ${r.branch} vào ${r.baseBranch}` : r.outcome === "pr" ? `đã tạo PR ${r.prUrl}` : r.outcome === "discarded" ? "đã bỏ" : "đã kết thúc"}`);
      return 0;
    }
    case "notify": {
      // Called from CLI hooks: must be fast and never fail the hook.
      try {
        const id = v.session ?? process.env.SMART_SESSION;
        const state = v.state as "idle" | "blocked" | "running" | undefined;
        if (!id || !state) return 0;
        let nativeId: string | undefined;
        const payload = rest.find((r) => r.trim().startsWith("{"));
        if (payload) nativeId = (JSON.parse(payload) as Record<string, string>)["thread-id"];
        const { mgr } = manager(v);
        mgr.notify(id, state, { nativeId });
      } catch {
        /* ignore */
      }
      return 0;
    }
    case "daemon": {
      const sub = rest[0] ?? "run";
      if (sub === "socket") {
        console.log(socketPath());
        return 0;
      }
      if (sub === "status") {
        const ver = await daemonVersion();
        console.log(ver !== undefined ? `smartd đang chạy (${socketPath()}) · ${ver || "bản cũ"}${ver === DAEMON_VERSION ? "" : ` · CLI là ${DAEMON_VERSION}`}` : "smartd không chạy");
        return ver !== undefined ? 0 : 1;
      }
      if (sub === "stop") {
        if (await ping()) await request({ op: "shutdown" });
        return 0;
      }
      if (sub === "start") {
        await ensureDaemon();
        return 0;
      }
      const d = new Daemon();
      await d.listen();
      process.stderr.write(`[smartd] ${new Date().toISOString()} listening ${d.sock}\n`);
      const stop = () => void d.close().then(() => process.exit(0));
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      await new Promise(() => {});
      return 0;
    }
  }
  throw new Error(`Lệnh không hợp lệ: ${cmd}`);
}

/** Follow-up / review feedback: typed into the live terminal, or a resumed headless turn. */
async function deliver(mgr: SessionManager, s: SessionRecord, text: string, v: SessionCliValues) {
  if (s.mode === "terminal") {
    const t = (await liveTerms()).get(s.id);
    if (!t?.alive) {
      if (mgr.adapter(s.cli).promptOnResume) {
        // Stopped session: hand the text to the CLI as the prompt it resumes with. Pasting into a
        // TUI that has only just been spawned loses the input when it is not ready to read yet.
        await startTerminal(mgr, s, text);
        if (!v.json) console.log(`Đã khởi động lại ${s.id} với nội dung này.`);
        return;
      }
      await startTerminal(mgr, s);
    }
    // Bracketed paste keeps multi-line feedback as one message in TUI CLIs.
    await request({ op: "write", id: s.id, data: `\x1b[200~${text}\x1b[201~` });
    await new Promise((r) => setTimeout(r, 150));
    await request({ op: "write", id: s.id, data: "\r" });
    mgr.store.update(s.id, { state: "running" });
    if (!v.json) console.log(`Đã gửi vào terminal của ${s.id}.`);
    return;
  }
  const done = await mgr.runHeadless(s.id, text, { onEvent: v.json ? (e) => console.log(JSON.stringify(e)) : printEvent });
  if (!v.json) process.stderr.write(`[smart] ${done.id}: ${STATE_LABEL[done.state] ?? done.state}\n`);
}

function need(x: string | undefined, what: string): string {
  if (!x) throw new Error(`Thiếu <${what}>.`);
  return x;
}
