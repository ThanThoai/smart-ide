/**
 * Smoke test of the extension against a minimal fake `vscode` API: new session →
 * terminal bridged to the smartd PTY → review (vscode.changes) → done.
 * Real UI behaviour still needs a manual run in VS Code.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repo = join(fileURLToPath(import.meta.url), "../../../..");
const BIN = join(repo, "packages/server/dist/bin.js");
const FAKE = join(repo, "packages/core/test/fixtures/fake-cli.mjs");

class EventEmitter<T> {
  private ls: ((e: T) => void)[] = [];
  event = (l: (e: T) => void) => {
    this.ls.push(l);
    return { dispose() {} };
  };
  fire(e: T) {
    this.ls.forEach((l) => l(e));
  }
}

const commands = new Map<string, (...a: unknown[]) => unknown>();
const executed: { id: string; args: unknown[] }[] = [];
const terminals: { name: string; pty: any }[] = [];
const providers = new Map<string, any>();
const answers: { quickPick: ((items: any[]) => any)[]; input: string[] } = { quickPick: [], input: [] };
const messages: string[] = [];
let root: string;

const disposable = { dispose() {} };
const statusItem: { text?: string; backgroundColor?: { id: string }; show(): void; dispose(): void } = { show() {}, dispose() {} };
const fakeVscode = {
  EventEmitter,
  TreeItem: class {
    constructor(public label: string, public collapsibleState?: number) {}
  },
  ThemeIcon: class {
    constructor(public id: string, public color?: { id: string }) {}
  },
  ThemeColor: class {
    constructor(public id: string) {}
  },
  MarkdownString: class {
    constructor(public value: string) {}
  },
  RelativePattern: class {
    constructor(public base: string, public pattern: string) {}
  },
  Position: class {
    constructor(public line: number, public character: number) {}
  },
  Range: class {
    constructor(public start: unknown, public end: unknown) {}
  },
  Uri: {
    file: (p: string) => ({ scheme: "file", fsPath: p, path: p }),
    from: (o: { scheme: string; path: string; query: string }) => ({ ...o }),
  },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TerminalLocation: { Panel: 1, Editor: 2 },
  StatusBarAlignment: { Left: 1 },
  ProgressLocation: { Notification: 15 },
  window: {
    createOutputChannel: () => ({ appendLine: (l: string) => messages.push(l), dispose() {} }),
    createStatusBarItem: () => statusItem,
    registerTreeDataProvider: (id: string, p: unknown) => (providers.set(id, p), disposable),
    createTerminal: (o: { name: string; pty: any }) => {
      terminals.push(o);
      return { show() {}, dispose() {} };
    },
    onDidCloseTerminal: () => disposable,
    showQuickPick: async (items: any[]) => answers.quickPick.shift()?.(items),
    showInputBox: async () => answers.input.shift(),
    showInformationMessage: async (m: string) => void messages.push(m),
    showErrorMessage: async (m: string) => void messages.push("ERROR " + m),
    showWarningMessage: async () => "Bỏ",
    withProgress: (_o: unknown, fn: () => Promise<unknown>) => fn(),
  },
  workspace: {
    get workspaceFolders() {
      return [{ uri: { fsPath: root } }];
    },
    getConfiguration: () => ({ get: (k: string) => (k === "cliPath" ? BIN : k === "nodePath" ? process.execPath : undefined) }),
    createFileSystemWatcher: () => ({ onDidChange: () => disposable, onDidCreate: () => disposable, onDidDelete: () => disposable, dispose() {} }),
    registerTextDocumentContentProvider: (s: string, p: unknown) => (providers.set(s, p), disposable),
  },
  commands: {
    registerCommand: (id: string, fn: (...a: unknown[]) => unknown) => (commands.set(id, fn), disposable),
    executeCommand: async (id: string, ...args: unknown[]) => void executed.push({ id, args }),
  },
  extensions: { getExtension: () => undefined },
};

const waitFor = async (cond: () => boolean, ms = 8000) => {
  for (let t = 0; t < ms; t += 50) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("timeout");
};

const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  const home = mkdtempSync(join(tmpdir(), "smx-"));
  root = mkdtempSync(join(tmpdir(), "smart-ext-"));
  mkdirSync(join(root, ".smart/agents"), { recursive: true });
  writeFileSync(join(root, ".smart/agents/coder.md"), "---\nid: coder\ndescription: c\n---\nCoder.\n");
  writeFileSync(join(root, ".gitignore"), ".smart/.runs/\n.smart/.index/\n");
  writeFileSync(join(root, "a.txt"), "base\n");
  const env = { SMART_HOME: home, SMART_CLI_CLAUDE_CODE: FAKE, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const g = (...a: string[]) => execFileSync("git", a, { cwd: root });
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("commit", "-q", "-m", "init");

  const load = (Module as any)._load;
  (Module as any)._load = function (req: string, ...rest: unknown[]) {
    return req === "vscode" ? fakeVscode : load.call(this, req, ...rest);
  };
});

afterAll(async () => {
  await promisify(execFile)(process.execPath, [BIN, "daemon", "stop"]).catch(() => {});
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
});

describe("vscode extension (fake API)", () => {
  it("new session → terminal → review → done", async () => {
    const ext = createRequire(import.meta.url)(join(repo, "packages/vscode/dist/extension.js"));
    ext.activate({ subscriptions: [] });
    const work = providers.get("smart.work");
    await waitFor(() => !!work && providers.get("smart.sources").items.length === 1);

    answers.quickPick.push((items) => items.find((i: { label: string }) => i.label === "coder"));
    answers.input.push("Sửa a.txt");
    await commands.get("smart.newSession")!();
    expect(messages.filter((m) => m.startsWith("ERROR"))).toEqual([]);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.name).toBe("claude · Sửa a.txt");

    // Pseudoterminal ↔ smartd PTY.
    const pty = terminals[0]!.pty;
    let screen = "";
    pty.onDidWrite((d: string) => (screen += d));
    pty.open({ columns: 100, rows: 30 });
    await waitFor(() => screen.includes("FAKE READY"));
    pty.handleInput("from vscode\r");
    await work.reload();
    const s = work.sessions[0];
    await waitFor(() => existsSync(join(s.cwd, "typed.txt")));
    writeFileSync(join(s.cwd, "a.txt"), "changed\n");

    // Session tree groups by state.
    const groups = work.getChildren();
    expect(groups.map((g: { label: string }) => g.label)).toEqual(["Đang chạy"]);
    const item = work.getTreeItem(work.getChildren(groups[0])[0]);
    expect(item.contextValue).toContain("worktree");
    // State look: one icon + theme colour per state, same on the group header and the row.
    expect(item.iconPath).toMatchObject({ id: "circle-filled", color: { id: "smartIde.sessionRunning" } });
    expect(work.getTreeItem(groups[0]).iconPath).toEqual(item.iconPath);
    const look = (state: string) => work.getTreeItem({ kind: "session", s: { ...s, state } }).iconPath;
    expect(look("blocked")).toMatchObject({ id: "bell-dot", color: { id: "smartIde.sessionWaiting" } });
    expect(look("review")).toMatchObject({ id: "check", color: { id: "smartIde.sessionReview" } });
    expect(look("failed")).toMatchObject({ id: "error", color: { id: "smartIde.sessionFailed" } });
    expect(look("sleeping")).toMatchObject({ id: "circle-outline", color: { id: "smartIde.sessionIdle" } });
    // The status bar is highlighted only while a session waits for the user.
    expect(statusItem.backgroundColor).toBeUndefined();
    work.onSessions([{ ...s, state: "blocked" }]);
    expect(statusItem.backgroundColor).toEqual({ id: "statusBarItem.warningBackground" });
    work.onSessions(work.sessions);
    expect(statusItem.backgroundColor).toBeUndefined();

    await commands.get("smart.review")!({ kind: "session", s });
    const changes = executed.find((e) => e.id === "vscode.changes")!;
    const tuples = changes.args[1] as any[][];
    expect(tuples.map((t) => t[0].fsPath.split("/").pop()).sort()).toEqual(["a.txt", "typed.txt"]);
    const modified = tuples.find((t) => t[0].fsPath.endsWith("a.txt"))!;
    expect(await providers.get("smart-base").provideTextDocumentContent({ query: modified[1].query })).toBe("base\n");
    expect(tuples.find((t) => t[0].fsPath.endsWith("typed.txt"))![1]).toBeUndefined();

    answers.quickPick.push((items) => {
      expect(items[0].how).toBe("merge"); // no remote → merge is the default (§15.1 #5)
      return items[0];
    });
    await commands.get("smart.done")!({ kind: "session", s });
    expect(messages.some((m) => m.includes("đã merge"))).toBe(true);
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("changed\n");
    pty.close();
  }, 40000);
});
