/**
 * §7.4 terminal mode: smartd owns one PTY per session so a session survives
 * closing its terminal tab; `smart attach` and the VS Code extension connect
 * over a unix socket.
 *
 * Protocol: newline-delimited JSON on `$SMART_HOME/smartd.sock`.
 *   request  {op:"ping"|"list"|"spawn"|"write"|"resize"|"kill"|"shutdown", ...} → one response line {ok, ...}
 *   ("kill" answers after the process has exited)
 *   {op:"attach", id, cols, rows} turns the connection into a stream:
 *     server → {t:"out", d} (scrollback replayed first) | {t:"exit", code}
 *     client → {t:"in", d} | {t:"resize", cols, rows}
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { SessionStore, smartHome } from "@smart-ide/core";
import type { IPty } from "node-pty";

const SCROLLBACK = 512 * 1024;
/** How long an exited terminal (and its scrollback) stays attachable before it is dropped. */
const EXITED_TTL_MS = Number(process.env.SMART_TERM_TTL_MS) || 10 * 60 * 1000;
/** Bump when the socket protocol changes. Part of the version a client compares with its own. */
const PROTOCOL = 2;

/** `<package version>/<protocol>`: a daemon left running across an upgrade reports a different value. */
export const DAEMON_VERSION: string = (() => {
  try {
    return `${(createRequire(import.meta.url)("../package.json") as { version: string }).version}/${PROTOCOL}`;
  } catch {
    return `unknown/${PROTOCOL}`;
  }
})();

/**
 * `$SMART_SOCKET`, else `$SMART_HOME/smartd.sock`. Unix socket paths are limited
 * to ~104 bytes on macOS, so long homes fall back to a hashed name in tmpdir.
 */
export function socketPath(home = smartHome()): string {
  if (process.env.SMART_SOCKET) return process.env.SMART_SOCKET;
  const p = join(home, "smartd.sock");
  if (Buffer.byteLength(p) <= 100) return p;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmpdir(), `smartd-${uid}-${createHash("sha1").update(home).digest("hex").slice(0, 12)}.sock`);
}

interface Term {
  id: string;
  root: string;
  pty: IPty;
  buf: string;
  clients: Set<Socket>;
  exited?: number;
  startedAt: string;
}

export interface SpawnRequest {
  id: string;
  root: string;
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
}

export interface TermInfo {
  id: string;
  pid: number;
  alive: boolean;
  exitCode?: number;
  clients: number;
  startedAt: string;
}

const require = createRequire(import.meta.url);

/** node-pty 1.1.0 ships `spawn-helper` without the exec bit when installed by some package managers. */
function loadPty(): typeof import("node-pty") {
  const pkg = dirname(require.resolve("node-pty/package.json"));
  for (const dir of [join(pkg, "prebuilds", `${process.platform}-${process.arch}`), join(pkg, "build", "Release")]) {
    const helper = join(dir, "spawn-helper");
    try {
      if (existsSync(helper) && !(statSync(helper).mode & 0o111)) chmodSync(helper, 0o755);
    } catch {
      /* read-only install: spawn will report it */
    }
  }
  return require("node-pty");
}

export class Daemon {
  private terms = new Map<string, Term>();
  private server?: Server;
  private pty = loadPty();

  constructor(readonly sock = socketPath()) {}

  async listen(): Promise<void> {
    mkdirSync(dirname(this.sock), { recursive: true });
    if (existsSync(this.sock)) {
      if (await ping(this.sock)) throw new Error(`smartd đã chạy (${this.sock}).`);
      unlinkSync(this.sock);
    }
    this.server = createServer((sock) => this.onConnection(sock));
    // Create the socket owner-only from the start: a chmod after listen() leaves a window in
    // which another local user can connect (the path may be in the shared tmpdir) and spawn processes.
    const umask = process.umask(0o077);
    try {
      await new Promise<void>((res, rej) => {
        this.server!.once("error", rej);
        this.server!.listen(this.sock, () => res());
      });
    } finally {
      process.umask(umask);
    }
    chmodSync(this.sock, 0o600);
  }

  async close(): Promise<void> {
    await Promise.all([...this.terms.values()].map(stopTerm));
    await new Promise<void>((res) => (this.server ? this.server.close(() => res()) : res()));
    try {
      unlinkSync(this.sock);
    } catch {
      /* gone */
    }
  }

  private onConnection(sock: Socket) {
    const rl = createInterface({ input: sock });
    let attached: Term | undefined;
    const reply = (o: unknown) => sock.writable && sock.write(JSON.stringify(o) + "\n");
    rl.on("line", (line) => {
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        return reply({ ok: false, error: "bad json" });
      }
      if (attached) {
        if (m.t === "in" && attached.exited === undefined) attached.pty.write(m.d);
        else if (m.t === "resize" && attached.exited === undefined) attached.pty.resize(m.cols, m.rows);
        return;
      }
      if (m.op === "kill") {
        // Reply only once the process is gone, so `smart done` never commits or removes the
        // worktree while the CLI can still write to it.
        const t = this.terms.get(m.id);
        void (t ? stopTerm(t) : Promise.resolve()).then(() => reply({ ok: true }));
        return;
      }
      try {
        const res = this.handle(m, sock);
        if (m.op === "attach") {
          attached = res as Term;
          return;
        }
        reply({ ok: true, ...(res as object) });
        if (m.op === "shutdown") void this.close().then(() => process.exit(0));
      } catch (e) {
        reply({ ok: false, error: (e as Error).message });
      }
    });
    sock.on("close", () => attached?.clients.delete(sock));
    sock.on("error", () => attached?.clients.delete(sock));
  }

  private term(id: string): Term {
    const t = this.terms.get(id);
    if (!t) throw new Error(`Không có terminal cho session "${id}".`);
    return t;
  }

  private handle(m: any, sock: Socket): unknown {
    switch (m.op) {
      case "ping":
        return { pid: process.pid, version: DAEMON_VERSION };
      case "list":
        return { terms: [...this.terms.values()].map(info) };
      case "spawn":
        return { term: info(this.spawn(m as SpawnRequest)) };
      case "write":
        this.live(m.id).pty.write(m.data);
        return {};
      case "resize":
        this.live(m.id).pty.resize(m.cols, m.rows);
        return {};
      case "attach": {
        const t = this.term(m.id);
        sock.write(JSON.stringify({ ok: true }) + "\n");
        if (t.buf) sock.write(JSON.stringify({ t: "out", d: t.buf }) + "\n");
        if (t.exited !== undefined) sock.write(JSON.stringify({ t: "exit", code: t.exited }) + "\n");
        else {
          if (m.cols && m.rows) t.pty.resize(m.cols, m.rows);
          t.clients.add(sock);
        }
        return t;
      }
      case "shutdown":
        return {};
      default:
        throw new Error(`op không hợp lệ: ${m.op}`);
    }
  }

  private live(id: string): Term {
    const t = this.term(id);
    if (t.exited !== undefined) throw new Error(`Terminal của "${id}" đã thoát.`);
    return t;
  }

  spawn(r: SpawnRequest): Term {
    const prev = this.terms.get(r.id);
    if (prev && prev.exited === undefined) throw new Error(`Session "${r.id}" đã có terminal đang chạy.`);
    const pty = this.pty.spawn(r.file, r.args, {
      name: "xterm-256color",
      cols: r.cols ?? 120,
      rows: r.rows ?? 32,
      cwd: r.cwd,
      env: { ...r.env, TERM: "xterm-256color" },
    });
    const t: Term = { id: r.id, root: r.root, pty, buf: "", clients: new Set(prev?.clients ?? []), startedAt: new Date().toISOString() };
    this.terms.set(r.id, t);
    pty.onData((d) => {
      t.buf = (t.buf + d).slice(-SCROLLBACK);
      const line = JSON.stringify({ t: "out", d }) + "\n";
      for (const c of t.clients) c.write(line);
    });
    pty.onExit(({ exitCode }) => {
      t.exited = exitCode;
      const line = JSON.stringify({ t: "exit", code: exitCode }) + "\n";
      for (const c of t.clients) c.write(line);
      t.clients.clear();
      // Keep the scrollback for a late attach, then free it; a respawn replaces the entry itself.
      setTimeout(() => {
        if (this.terms.get(t.id) === t) this.terms.delete(t.id);
      }, EXITED_TTL_MS).unref();
      // The CLI process ended; the session stays resumable unless it was finished.
      try {
        const store = new SessionStore(t.root);
        const s = store.get(t.id);
        // Only a turn in flight is downgraded: `review`, `idle` and `failed` already say what the
        // user has to do next, and must survive the CLI being closed.
        if (s && (s.state === "running" || s.state === "blocked")) store.update(t.id, { state: "sleeping" });
      } catch {
        /* record removed */
      }
    });
    return t;
  }
}

/** SIGTERM, then SIGKILL after 2s: interactive CLIs may ignore SIGHUP (e.g. while showing a prompt). */
function stopTerm(t: Term): Promise<void> {
  if (t.exited !== undefined) return Promise.resolve();
  return new Promise((res) => {
    const timer = setTimeout(() => {
      try {
        process.kill(t.pty.pid, "SIGKILL");
      } catch {
        /* gone */
      }
      // Normally onExit resolves right after the SIGKILL; do not hang if it never fires.
      setTimeout(res, 1000);
    }, 2000);
    t.pty.onExit(() => {
      clearTimeout(timer);
      res();
    });
    t.pty.kill("SIGTERM");
  });
}

function info(t: Term): TermInfo {
  return { id: t.id, pid: t.pty.pid, alive: t.exited === undefined, exitCode: t.exited, clients: t.clients.size, startedAt: t.startedAt };
}

// ---------------------------------------------------------------- client

export function ping(sock = socketPath()): Promise<boolean> {
  return new Promise((res) => {
    const c = connect(sock);
    c.once("connect", () => {
      c.end();
      res(true);
    });
    c.once("error", () => res(false));
  });
}

/** One request, one reply. Fails after `timeoutMs` instead of hanging on a daemon that stopped answering. */
export function request<T = any>(op: Record<string, unknown>, sock = socketPath(), timeoutMs = 10_000): Promise<T> {
  return new Promise((res, rej) => {
    const c = connect(sock);
    const rl = createInterface({ input: c });
    const timer = setTimeout(() => {
      c.destroy();
      rej(new Error(`smartd không trả lời sau ${timeoutMs} ms (op ${String(op.op)}).`));
    }, timeoutMs);
    const fail = (e: Error) => {
      clearTimeout(timer);
      rej(e);
    };
    c.once("error", fail);
    c.once("close", () => fail(new Error("smartd đóng kết nối trước khi trả lời.")));
    c.once("connect", () => c.write(JSON.stringify(op) + "\n"));
    rl.once("line", (line) => {
      clearTimeout(timer);
      c.end();
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        return rej(new Error("smartd trả lời không hợp lệ."));
      }
      if (m.ok) res(m as T);
      else rej(new Error(m.error));
    });
  });
}

/** Version of the running daemon; undefined when none is running, "" for one too old to report it. */
export async function daemonVersion(sock = socketPath()): Promise<string | undefined> {
  if (!(await ping(sock))) return undefined;
  try {
    return (await request<{ version?: string }>({ op: "ping" }, sock, 2000)).version ?? "";
  } catch {
    return "";
  }
}

export interface Attachment {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
  onData(cb: (d: string) => void): void;
  exited: Promise<number | undefined>;
}

/** Attach to a session terminal. Resolves after the scrollback handshake. */
export function attach(id: string, size: { cols: number; rows: number }, sock = socketPath()): Promise<Attachment> {
  return new Promise((res, rej) => {
    const c = connect(sock);
    const rl = createInterface({ input: c });
    const listeners: ((d: string) => void)[] = [];
    const pending: string[] = [];
    let ready = false;
    let resolveExit!: (code: number | undefined) => void;
    const exited = new Promise<number | undefined>((r) => (resolveExit = r));
    c.once("error", rej);
    c.on("close", () => resolveExit(undefined));
    c.once("connect", () => c.write(JSON.stringify({ op: "attach", id, ...size }) + "\n"));
    rl.on("line", (line) => {
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        if (!ready) {
          c.destroy();
          rej(new Error("smartd trả lời không hợp lệ."));
        }
        return; // one corrupt frame must not take the attached terminal down
      }
      if (!ready) {
        if (!m.ok) {
          c.end(); // a refused attach must not leave the connection open
          return rej(new Error(m.error));
        }
        ready = true;
        return res({
          write: (d) => c.writable && c.write(JSON.stringify({ t: "in", d }) + "\n"),
          resize: (cols, rows) => c.writable && c.write(JSON.stringify({ t: "resize", cols, rows }) + "\n"),
          close: () => c.end(),
          onData: (cb) => {
            listeners.push(cb);
            pending.splice(0).forEach(cb);
          },
          exited,
        });
      }
      if (m.t === "out") {
        if (listeners.length) listeners.forEach((l) => l(m.d));
        else pending.push(m.d);
      } else if (m.t === "exit") {
        resolveExit(m.code);
        c.end();
      }
    });
  });
}
