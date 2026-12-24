import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = join(fileURLToPath(import.meta.url), "../../../..");
const BIN = join(repo, "packages/server/dist/bin.js");
const FAKE = join(repo, "packages/core/test/fixtures/fake-cli.mjs");
const run = promisify(execFile);

let home: string;
let root: string;
let env: NodeJS.ProcessEnv;

const smart = async (...args: string[]) => (await run(process.execPath, [BIN, ...args, "--root", root, "--no-user"], { env })).stdout;
const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  for (let t = 0; t < ms; t += 50) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timeout");
};

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "smh-"));
  root = mkdtempSync(join(tmpdir(), "smart-ws-"));
  mkdirSync(join(root, ".smart/agents"), { recursive: true });
  writeFileSync(join(root, ".smart/agents/coder.md"), "---\nid: coder\ndescription: c\npermissions: { edit_file: allow }\n---\nCoder.\n");
  writeFileSync(join(root, ".gitignore"), ".smart/.runs/\n.smart/.index/\n");
  env = {
    ...process.env,
    SMART_HOME: home,
    SMART_CLI_CLAUDE_CODE: FAKE,
    FAKE_LOG: join(home, "fake.log"),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
  };
  const g = (...a: string[]) => execFileSync("git", a, { cwd: root, env });
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
});

afterAll(async () => {
  await run(process.execPath, [BIN, "daemon", "stop"], { env }).catch(() => {});
});

describe("smart session commands + PTY daemon", () => {
  it("new (terminal) → send → ls → review → done --merge", async () => {
    const created = JSON.parse(await smart("new", "--agent", "coder", "--json", "Sửa lỗi phân trang"));
    expect(created.state).toBe("running");
    expect(created.started).toBe(true);
    const id: string = created.id;

    // The fake CLI runs in the daemon's PTY, inside the worktree, with the first prompt as argv[0].
    await waitFor(() => existsSync(env.FAKE_LOG!));
    const launch = JSON.parse(readFileSync(env.FAKE_LOG!, "utf8").trim().split("\n")[0]!);
    expect(launch.argv[0]).toBe("Sửa lỗi phân trang");
    expect(launch.cwd).toContain(join(home, "worktrees"));

    let ls = JSON.parse(await smart("ls", "--json"));
    expect(ls[0]).toMatchObject({ id, terminal: { alive: true } });

    // Text typed into the live terminal (bracketed paste + Enter) reaches the CLI.
    await smart("send", id, "hello agent");
    await waitFor(() => existsSync(join(created.cwd, "typed.txt")));
    expect(readFileSync(join(created.cwd, "typed.txt"), "utf8")).toContain("hello agent");

    // Hook from the CLI: turn ended with changes → review.
    await smart("notify", "--session", id, "--state", "idle");
    ls = JSON.parse(await smart("ls", "--json"));
    expect(ls[0].state).toBe("review");

    const review = JSON.parse(await smart("review", id, "--json"));
    expect(review.files).toEqual([{ status: "A", path: "typed.txt" }]);
    expect(await smart("review", id)).toContain("+hello agent");

    const done = JSON.parse(await smart("done", id, "--json"));
    expect(done).toMatchObject({ state: "done", outcome: "merged" });
    expect(existsSync(join(root, "typed.txt"))).toBe(true);
    expect(JSON.parse(await smart("ls", "--json"))).toEqual([]);
  }, 30000);

  it("terminal exit → sleeping; send to a stopped session restarts it with --resume and the text as prompt", async () => {
    const created = JSON.parse(await smart("new", "--agent", "coder", "--json", "Phiên hai"));
    const id: string = created.id;
    await smart("send", id, "quit");
    await waitFor(async () => JSON.parse(await smart("ls", "--json")).find((s: { id: string }) => s.id === id).state === "sleeping");
    await smart("send", id, "again");
    const launches = () =>
      readFileSync(env.FAKE_LOG!, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.cwd === realpathSync(created.cwd));
    await waitFor(() => launches().length === 2);
    // The follow-up is the prompt the CLI resumes with, not text pasted into a TUI that is still starting.
    expect(launches()[1].argv.slice(0, 3)).toEqual(["again", "--resume", created.nativeId]);
    await smart("done", id, "--discard");
  }, 30000);

  it("a stopped CLI keeps `review`; kill and done wait for the process to exit", async () => {
    const { request } = await import("../src/daemon.js");
    const sock = join(home, "smartd.sock");
    const alive = async (id: string) => (await request<{ terms: { id: string; alive: boolean }[] }>({ op: "list" }, sock)).terms.find((t) => t.id === id)?.alive;
    const created = JSON.parse(await smart("new", "--agent", "coder", "--json", "Phiên review"));
    const id: string = created.id;
    const state = async () => JSON.parse(await smart("ls", "--json")).find((s: { id: string }) => s.id === id).state;
    await smart("send", id, "work");
    await waitFor(() => existsSync(join(created.cwd, "typed.txt")));
    await smart("notify", "--session", id, "--state", "idle");
    expect(await state()).toBe("review");

    // The kill request answers only after the process is gone, and the exit does not hide the pending review.
    await request({ op: "kill", id }, sock);
    expect(await alive(id)).toBe(false);
    expect(await state()).toBe("review");

    // `done` on a live terminal: the CLI is stopped before the worktree is removed.
    await smart("start", id);
    expect(await alive(id)).toBe(true);
    const done = JSON.parse(await smart("done", id, "--discard", "--json"));
    expect(done).toMatchObject({ state: "done", outcome: "discarded" });
    expect(await alive(id)).toBe(false);
    expect(existsSync(created.cwd)).toBe(false);
  }, 30000);

  it("ls marks terminal sessions sleeping when smartd is gone", async () => {
    const created = JSON.parse(await smart("new", "--agent", "coder", "--json", "Phiên ba"));
    await run(process.execPath, [BIN, "daemon", "stop"], { env });
    const s = JSON.parse(await smart("ls", "--json")).find((x: { id: string }) => x.id === created.id);
    expect(s).toMatchObject({ state: "sleeping", terminal: null });
    await smart("done", created.id, "--discard");
  }, 30000);

  it("headless run prints events and ends in review", async () => {
    const out = await smart("new", "--agent", "coder", "--headless", "--json", "Viết file");
    const events = out.trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["backend_session", "text_delta", "tool_call", "usage", "done"]));
    const ls = JSON.parse(await smart("ls", "--json"));
    expect(ls[0]).toMatchObject({ mode: "headless", state: "review" });
    await smart("done", ls[0].id, "--discard");
  }, 30000);
});
