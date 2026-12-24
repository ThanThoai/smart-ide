import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, statSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = join(fileURLToPath(import.meta.url), "../../../..");
const BIN = join(repo, "packages/server/dist/bin.js");
const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  for (let t = 0; t < ms; t += 25) {
    if (await cond()) return;
    await sleep(25);
  }
  throw new Error("timeout");
};

type Mod = typeof import("../src/daemon.js");
let d: Mod;
let home: string;
const saved: Record<string, string | undefined> = {};
const servers: Server[] = [];

/** A stand-in daemon: answers each JSON line with whatever `reply` returns (undefined = stay silent). */
function fake(sock: string, reply: (m: any, stop: () => void) => unknown): Promise<Server> {
  return new Promise((res) => {
    const srv = createServer((c) => {
      let buf = "";
      c.on("error", () => {});
      c.on("data", (chunk) => {
        buf += chunk;
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const out = reply(JSON.parse(line), () => srv.close(() => existsSync(sock) && unlinkSync(sock)));
          if (out !== undefined) c.write((typeof out === "string" ? out : JSON.stringify(out)) + "\n");
        }
      });
    });
    servers.push(srv);
    srv.listen(sock, () => res(srv));
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "smd-"));
  for (const [k, v] of Object.entries({ SMART_HOME: home, SMART_TERM_TTL_MS: "300" })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  delete process.env.SMART_SOCKET;
  d = await import("../src/daemon.js"); // after the env is set: the TTL is read at load
});
afterAll(async () => {
  for (const s of servers) s.close();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
});

describe("smartd hygiene", () => {
  it("socket is owner-only, ping reports the version, exited terminals are dropped after the TTL", async () => {
    const sock = join(home, "a.sock");
    const daemon = new d.Daemon(sock);
    await daemon.listen();
    try {
      expect(statSync(sock).mode & 0o777).toBe(0o600);
      expect(d.DAEMON_VERSION).toMatch(/^\d+\.\d+\.\d+\/\d+$/);
      expect(await d.daemonVersion(sock)).toBe(d.DAEMON_VERSION);

      const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
      await d.request({ op: "spawn", id: "t1", root: home, file: "/bin/sh", args: ["-c", "echo xin-chào"], cwd: home, env }, sock);
      const term = async () => (await d.request<{ terms: { id: string; alive: boolean }[] }>({ op: "list" }, sock)).terms.find((t) => t.id === "t1");
      await waitFor(async () => (await term())?.alive === false);
      // Still attachable right after exit: scrollback, then the exit code.
      const a = await d.attach("t1", { cols: 80, rows: 24 }, sock);
      let out = "";
      a.onData((x) => (out += x));
      expect(await a.exited).toBe(0);
      expect(out).toContain("xin-chào");
      await waitFor(async () => (await term()) === undefined, 3000);
      await expect(d.attach("t1", { cols: 80, rows: 24 }, sock)).rejects.toThrow(/Không có terminal/);
    } finally {
      await daemon.close();
    }
  }, 20000);

  it("request times out on a silent daemon; attach rejects a corrupt handshake", async () => {
    const silent = join(home, "silent.sock");
    await fake(silent, () => undefined);
    const t0 = Date.now();
    await expect(d.request({ op: "list" }, silent, 200)).rejects.toThrow(/không trả lời sau 200 ms \(op list\)/);
    expect(Date.now() - t0).toBeLessThan(2000);

    const garbage = join(home, "garbage.sock");
    await fake(garbage, () => "not json");
    await expect(d.request({ op: "list" }, garbage)).rejects.toThrow(/không hợp lệ/);
    await expect(d.attach("x", { cols: 80, rows: 24 }, garbage)).rejects.toThrow(/không hợp lệ/);
    // A daemon from before the version field counts as "old", not as absent.
    const old = join(home, "old.sock");
    await fake(old, (m) => (m.op === "ping" ? { ok: true, pid: 1 } : { ok: true, terms: [] }));
    expect(await d.daemonVersion(old)).toBe("");
    expect(await d.daemonVersion(join(home, "none.sock"))).toBeUndefined();
  }, 20000);

  it("an idle daemon of another version is replaced; one with live terminals is kept with a notice", async () => {
    const sock = join(home, "swap.sock");
    const env = { ...process.env, SMART_SOCKET: sock };
    const ops: string[] = [];
    await fake(sock, (m, stop) => {
      ops.push(m.op);
      if (m.op === "shutdown") setTimeout(stop, 10);
      return m.op === "ping" ? { ok: true, pid: 1, version: "0.0.1/1" } : m.op === "list" ? { ok: true, terms: [] } : { ok: true };
    });
    expect((await run(process.execPath, [BIN, "daemon", "status"], { env }).catch((e) => e)).stdout).toContain(`0.0.1/1 · CLI là ${d.DAEMON_VERSION}`);
    await run(process.execPath, [BIN, "daemon", "start"], { env });
    try {
      expect(ops).toContain("shutdown");
      expect(await d.daemonVersion(sock)).toBe(d.DAEMON_VERSION);
    } finally {
      await run(process.execPath, [BIN, "daemon", "stop"], { env });
    }

    const busy = join(home, "busy.sock");
    const busyOps: string[] = [];
    await fake(busy, (m) => {
      busyOps.push(m.op);
      return m.op === "ping" ? { ok: true, pid: 1, version: "0.0.1/1" } : m.op === "list" ? { ok: true, terms: [{ id: "s", pid: 2, alive: true, clients: 0, startedAt: "" }] } : { ok: true };
    });
    const r = await run(process.execPath, [BIN, "daemon", "start"], { env: { ...process.env, SMART_SOCKET: busy } });
    expect(r.stderr).toContain("smartd đang chạy là bản cũ (0.0.1/1");
    expect(busyOps).not.toContain("shutdown");
  }, 30000);
});
