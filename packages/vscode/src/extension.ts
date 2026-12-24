/**
 * Smart IDE extension (M3, layout G1 — design.md §10, §15.1 #7).
 * Thin client: everything goes through the `smart` CLI and the smartd socket,
 * so the terminal workflow and the extension always see the same state.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import * as vscode from "vscode";

interface Session {
  id: string;
  title: string;
  agent: string;
  cli: string;
  mode: "terminal" | "headless";
  isolation: "worktree" | "none";
  state: string;
  cwd: string;
  repoRoot?: string;
  branch?: string;
  baseBranch?: string;
  baseCommit?: string;
  usage?: { input: number; output: number; costUsd?: number };
  terminal: { alive: boolean } | null;
}

interface ResourceItem {
  type: "agent" | "skill" | "playbook" | "knowledge";
  id: string;
  fullId: string;
  source: string;
  title: string;
  tags: string[];
  path: string;
  description?: string;
  status?: string;
  runtime?: { cli?: string; mode?: string } | null;
}

const GROUPS: { label: string; states: string[] }[] = [
  { label: "Chờ bạn", states: ["blocked"] },
  { label: "Đang chạy", states: ["running"] },
  { label: "Cần review", states: ["review"] },
  { label: "Rảnh", states: ["idle", "sleeping", "failed"] },
];

/**
 * One icon and one colour per session state, the same in the tree, the group headers and the
 * status bar. The shapes differ too, so a state never depends on colour alone. Colours are the
 * `smartIde.session*` ids from package.json: the Smart IDE themes set them, other themes get the defaults.
 */
const STATE_LOOK: Record<string, { icon: string; color: string }> = {
  blocked: { icon: "bell-dot", color: "smartIde.sessionWaiting" },
  running: { icon: "circle-filled", color: "smartIde.sessionRunning" },
  review: { icon: "check", color: "smartIde.sessionReview" },
  failed: { icon: "error", color: "smartIde.sessionFailed" },
};
const IDLE_LOOK = { icon: "circle-outline", color: "smartIde.sessionIdle" };
const stateIcon = (state: string) => {
  const look = STATE_LOOK[state] ?? IDLE_LOOK;
  return new vscode.ThemeIcon(look.icon, new vscode.ThemeColor(look.color));
};

let root: string | undefined;
let out: vscode.OutputChannel;

function cli(): { node: string; bin: string } {
  const cfg = vscode.workspace.getConfiguration("smartIde");
  const ext = vscode.extensions.getExtension("smart-ide.smart-ide");
  // Built into the Smart IDE fork: <appRoot>/extensions/smart-ide → <appRoot>/resources/smartd (F0).
  const forkSmartd = ext ? join(ext.extensionPath, "..", "..", "resources", "smartd") : "";
  const inFork = !!forkSmartd && existsSync(join(forkSmartd, "server", "dist", "bin.js"));
  // Monorepo layout: packages/vscode → packages/server.
  const bundled = inFork ? join(forkSmartd, "server", "dist", "bin.js") : ext ? join(ext.extensionPath, "..", "server", "dist", "bin.js") : "";
  const bundledNode = inFork && existsSync(join(forkSmartd, "node")) ? join(forkSmartd, "node") : "node";
  return { node: cfg.get<string>("nodePath") || bundledNode, bin: cfg.get<string>("cliPath") || bundled };
}

function smart(args: string[]): Promise<string> {
  const { node, bin } = cli();
  if (!bin || !existsSync(bin)) return Promise.reject(new Error(`Không thấy CLI smart (${bin || "chưa cấu hình"}). Đặt smartIde.cliPath.`));
  return new Promise((res, rej) => {
    execFile(node, [bin, ...args, "--root", root!], { maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (stderr.trim()) out.appendLine(stderr.trim());
      if (err) rej(new Error(stderr.trim() || err.message));
      else res(stdout);
    });
  });
}
const smartJson = async <T>(args: string[]): Promise<T> => JSON.parse(await smart([...args, "--json"])) as T;

function findRoot(): string | undefined {
  for (const f of vscode.workspace.workspaceFolders ?? []) if (existsSync(join(f.uri.fsPath, ".smart"))) return f.uri.fsPath;
  return undefined;
}

// ------------------------------------------------------------------ Work view

type WorkNode = { kind: "group"; label: string; state: string; items: Session[] } | { kind: "session"; s: Session };

class WorkProvider implements vscode.TreeDataProvider<WorkNode> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  sessions: Session[] = [];
  onSessions?: (s: Session[]) => void;

  async reload() {
    try {
      this.sessions = await smartJson<Session[]>(["ls"]);
    } catch (e) {
      out.appendLine(String(e));
    }
    this.onSessions?.(this.sessions);
    this.emitter.fire();
  }

  getChildren(n?: WorkNode): WorkNode[] {
    if (!n) {
      return GROUPS.map((g) => ({ kind: "group" as const, label: g.label, state: g.states[0]!, items: this.sessions.filter((s) => g.states.includes(s.state)) })).filter(
        (g) => g.items.length,
      );
    }
    return n.kind === "group" ? n.items.map((s) => ({ kind: "session" as const, s })) : [];
  }

  getTreeItem(n: WorkNode): vscode.TreeItem {
    if (n.kind === "group") {
      const it = new vscode.TreeItem(`${n.label} (${n.items.length})`, vscode.TreeItemCollapsibleState.Expanded);
      it.iconPath = stateIcon(n.state);
      return it;
    }
    const s = n.s;
    const it = new vscode.TreeItem(s.title, vscode.TreeItemCollapsibleState.None);
    it.id = s.id;
    it.description = `${s.agent} · ${s.cli}${s.mode === "headless" ? " · headless" : s.terminal?.alive ? "" : " · đã dừng"}`;
    it.tooltip = new vscode.MarkdownString(
      [`**${s.title}**`, `\`${s.id}\``, `agent ${s.agent} · ${s.cli} · ${s.mode}`, s.branch ? `nhánh \`${s.branch}\` ← \`${s.baseBranch}\`` : "chạy trên workspace", s.usage?.costUsd ? `chi phí $${s.usage.costUsd.toFixed(4)}` : ""]
        .filter(Boolean)
        .join("\n\n"),
    );
    it.contextValue = ["session", s.mode === "terminal" ? "terminal" : "", s.isolation === "worktree" ? "worktree" : ""].join(" ");
    it.iconPath = stateIcon(s.state);
    it.command =
      s.mode === "terminal"
        ? { command: "smart.openTerminal", title: "Mở terminal", arguments: [n] }
        : { command: "smart.review", title: "Review", arguments: [n] };
    return it;
  }
}

// --------------------------------------------------------------- Sources view

type SrcNode = { kind: "type"; label: string; type: ResourceItem["type"] } | { kind: "item"; r: ResourceItem };

class SourcesProvider implements vscode.TreeDataProvider<SrcNode> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  items: ResourceItem[] = [];

  async reload() {
    try {
      this.items = await smartJson<ResourceItem[]>(["list"]);
    } catch (e) {
      out.appendLine(String(e));
    }
    this.emitter.fire();
  }

  getChildren(n?: SrcNode): SrcNode[] {
    if (!n) {
      return (
        [
          ["Agent", "agent"],
          ["Skill", "skill"],
          ["Playbook", "playbook"],
          ["Knowledge", "knowledge"],
        ] as const
      ).map(([label, type]) => ({ kind: "type" as const, label, type }));
    }
    return n.kind === "type" ? this.items.filter((r) => r.type === n.type).map((r) => ({ kind: "item" as const, r })) : [];
  }

  getTreeItem(n: SrcNode): vscode.TreeItem {
    if (n.kind === "type") {
      const count = this.items.filter((r) => r.type === n.type).length;
      return new vscode.TreeItem(`${n.label} (${count})`, vscode.TreeItemCollapsibleState.Collapsed);
    }
    const r = n.r;
    const it = new vscode.TreeItem(r.type === "knowledge" ? r.id : r.title || r.id, vscode.TreeItemCollapsibleState.None);
    it.description = [r.type === "agent" && r.runtime?.cli ? r.runtime.cli : "", r.source !== "workspace" ? r.source : "", r.status && r.status !== "current" ? r.status : ""]
      .filter(Boolean)
      .join(" · ");
    it.tooltip = `${r.fullId}${r.description ? `\n${r.description}` : ""}${r.tags.length ? `\n#${r.tags.join(" #")}` : ""}`;
    it.resourceUri = vscode.Uri.file(r.path);
    it.command = { command: "vscode.open", title: "Mở", arguments: [vscode.Uri.file(r.path)] };
    return it;
  }
}

// ------------------------------------------------------------------ terminals

const terminals = new Map<string, vscode.Terminal>();

/** A VS Code terminal bound to the session PTY living in smartd (§7.4). */
function sessionPty(id: string, socket: string): vscode.Pseudoterminal {
  const write = new vscode.EventEmitter<string>();
  const close = new vscode.EventEmitter<number | void>();
  let sock: Socket | undefined;
  const send = (o: unknown) => sock?.writable && sock.write(JSON.stringify(o) + "\n");
  return {
    onDidWrite: write.event,
    onDidClose: close.event,
    open(dim) {
      sock = connect(socket);
      const rl = createInterface({ input: sock });
      let ready = false;
      sock.on("connect", () => send({ op: "attach", id, cols: dim?.columns ?? 120, rows: dim?.rows ?? 32 }));
      sock.on("error", (e) => {
        write.fire(`\r\n[smart] ${e.message}\r\n`);
        close.fire(1);
      });
      rl.on("line", (line) => {
        const m = JSON.parse(line);
        if (!ready) {
          ready = true;
          if (!m.ok) {
            write.fire(`\r\n[smart] ${m.error}\r\n`);
            close.fire(1);
          }
          return;
        }
        if (m.t === "out") write.fire(m.d);
        else if (m.t === "exit") {
          write.fire(`\r\n[smart] CLI đã thoát (${m.code}). Mở lại terminal để resume.\r\n`);
          void work.reload();
        }
      });
    },
    close() {
      sock?.end(); // detach only: the session keeps running in smartd
    },
    handleInput(d) {
      send({ t: "in", d });
    },
    setDimensions(dim) {
      send({ t: "resize", cols: dim.columns, rows: dim.rows });
    },
  };
}

async function openTerminal(s: Session) {
  const existing = terminals.get(s.id);
  if (existing && s.terminal?.alive) {
    existing.show();
    return;
  }
  existing?.dispose();
  const { socket } = JSON.parse(await smart(["start", s.id])) as { socket: string };
  const loc = vscode.workspace.getConfiguration("smartIde").get<string>("terminalLocation") === "panel" ? vscode.TerminalLocation.Panel : vscode.TerminalLocation.Editor;
  const t = vscode.window.createTerminal({
    name: `${s.cli === "codex" ? "codex" : "claude"} · ${s.title}`.slice(0, 60),
    pty: sessionPty(s.id, socket),
    location: loc,
    iconPath: new vscode.ThemeIcon(s.cli === "codex" ? "hubot" : "sparkle"),
  });
  terminals.set(s.id, t);
  t.show();
  void work.reload();
}

// --------------------------------------------------------------------- review

class BaseContent implements vscode.TextDocumentContentProvider {
  provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const q = new URLSearchParams(uri.query);
    return new Promise((res) =>
      execFile("git", ["show", `${q.get("commit")}:${q.get("path")}`], { cwd: q.get("repo")!, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => res(err ? "" : stdout)),
    );
  }
}

async function review(s: Session) {
  const r = await smartJson<{ session: Session; files: { status: string; path: string }[] }>(["review", s.id]);
  if (!r.files.length) {
    void vscode.window.showInformationMessage(`${s.title}: không có thay đổi.`);
    return;
  }
  const base = (p: string) =>
    vscode.Uri.from({ scheme: "smart-base", path: "/" + p, query: new URLSearchParams({ repo: s.repoRoot ?? s.cwd, commit: s.baseCommit ?? "HEAD", path: p }).toString() });
  const changes = r.files.map((f) => {
    const mod = vscode.Uri.file(join(s.cwd, f.path));
    return f.status === "A" ? [mod, undefined, mod] : f.status === "D" ? [mod, base(f.path), undefined] : [mod, base(f.path), mod];
  });
  await vscode.commands.executeCommand("vscode.changes", `Review · ${s.title} (${s.branch} ← ${s.baseBranch})`, changes);
}

async function requestChanges(s: Session) {
  const text = await vscode.window.showInputBox({
    title: `Yêu cầu sửa · ${s.title}`,
    prompt: "Mỗi ý một dòng, phân tách bằng ' ;; '. Nội dung được gửi lại cho agent trong session.",
    ignoreFocusOut: true,
  });
  if (!text?.trim()) return;
  const args = ["review", s.id];
  for (const c of text.split(";;").map((x) => x.trim()).filter(Boolean)) args.push("--send", c);
  await smart(args);
  if (s.mode === "terminal") await openTerminal({ ...s, terminal: { alive: true } });
  void work.reload();
}

async function done(s: Session) {
  const r = await smartJson<{ defaultFinish: "merge" | "pr" | null }>(["review", s.id]);
  const opts = [
    { label: "$(git-merge) Merge vào " + (s.baseBranch ?? "nhánh gốc"), how: "merge" },
    { label: "$(git-pull-request) Đẩy nhánh và tạo PR", how: "pr" },
    { label: "$(trash) Bỏ thay đổi", how: "discard" },
  ];
  if (s.isolation !== "worktree") opts.splice(0, 2, { label: "$(check) Kết thúc", how: "merge" });
  opts.sort((a, b) => (a.how === r.defaultFinish ? -1 : b.how === r.defaultFinish ? 1 : 0));
  const pick = await vscode.window.showQuickPick(opts, { title: `Kết thúc · ${s.title}`, placeHolder: "Worktree được dọn sau khi kết thúc; nhánh được giữ khi merge hoặc PR" });
  if (!pick) return;
  if (pick.how === "discard") {
    const ok = await vscode.window.showWarningMessage(`Bỏ toàn bộ thay đổi của "${s.title}" và xoá nhánh ${s.branch}?`, { modal: true }, "Bỏ");
    if (ok !== "Bỏ") return;
  }
  const res = await smart(["done", s.id, `--${pick.how}`]);
  terminals.get(s.id)?.dispose();
  terminals.delete(s.id);
  void vscode.window.showInformationMessage(res.trim());
  void work.reload();
}

async function newSession() {
  const agents = (await smartJson<ResourceItem[]>(["list", "--type", "agent"])).filter((a) => a.type === "agent");
  const agent = await vscode.window.showQuickPick(
    agents.map((a) => ({ label: a.id, description: `${a.runtime?.cli ?? "claude-code"} · ${a.runtime?.mode ?? "terminal"}`, detail: a.description })),
    { title: "Session mới · chọn agent" },
  );
  if (!agent) return;
  const prompt = await vscode.window.showInputBox({ title: `Session mới · ${agent.label}`, prompt: "Việc cần làm (có thể bỏ trống để tự gõ trong terminal)", ignoreFocusOut: true });
  if (prompt === undefined) return;
  const s = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Đang tạo session và worktree…" }, () =>
    smartJson<Session>(["new", "--agent", agent.label, "--no-attach", ...(prompt.trim() ? [prompt.trim()] : [])]),
  );
  await openTerminal({ ...s, terminal: { alive: true } });
}

async function search() {
  const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { path?: string; line?: number }>();
  qp.title = "Tìm trong nguồn tri thức";
  qp.placeholder = "vd: refresh token sống bao lâu";
  qp.matchOnDescription = qp.matchOnDetail = true;
  let seq = 0;
  qp.onDidChangeValue(async (q) => {
    const my = ++seq;
    if (q.trim().length < 2) return;
    qp.busy = true;
    try {
      const rs = await smartJson<{ citation: string; heading_path: string; path: string; start_line: number; text: string; source: string }[]>(["search", q, "-k", "10"]);
      if (my !== seq) return;
      qp.items = rs.map((r) => ({ label: r.heading_path, description: `${r.citation} · ${r.source}`, detail: r.text.replace(/\s+/g, " ").slice(0, 160), path: r.path, line: r.start_line, alwaysShow: true }));
    } finally {
      if (my === seq) qp.busy = false;
    }
  });
  qp.onDidAccept(async () => {
    const it = qp.selectedItems[0];
    qp.hide();
    if (!it?.path) return;
    const doc = await vscode.workspace.openTextDocument(it.path);
    const pos = new vscode.Position(Math.max(0, (it.line ?? 1) - 1), 0);
    await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos) });
  });
  qp.show();
}

// --------------------------------------------------------------------- activate

let work: WorkProvider;

export function activate(ctx: vscode.ExtensionContext) {
  out = vscode.window.createOutputChannel("Smart IDE");
  root = findRoot();
  if (!root) return;
  work = new WorkProvider();
  const sources = new SourcesProvider();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "workbench.view.extension.smart-work";
  work.onSessions = (ss) => {
    const waiting = ss.filter((s) => s.state === "blocked").length;
    const rev = ss.filter((s) => s.state === "review").length;
    status.text = `$(terminal) ${ss.length}${waiting ? ` $(bell-dot) ${waiting}` : ""}${rev ? ` $(diff) ${rev}` : ""}`;
    status.tooltip = `Smart IDE: ${ss.length} session · ${waiting} chờ bạn · ${rev} cần review`;
    // The one place the status bar raises its voice: a session is waiting for the user.
    status.backgroundColor = waiting ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    status.show();
  };

  const pick = async (n?: WorkNode): Promise<Session | undefined> => {
    if (n?.kind === "session") return n.s;
    const live = work.sessions;
    const p = await vscode.window.showQuickPick(live.map((s) => ({ label: s.title, description: `${s.state} · ${s.agent}`, s })), { title: "Chọn session" });
    return p?.s;
  };
  const guard =
    (fn: (s: Session) => Promise<void>) =>
    async (n?: WorkNode) => {
      const s = await pick(n);
      if (!s) return;
      try {
        await fn(s);
      } catch (e) {
        void vscode.window.showErrorMessage((e as Error).message);
      }
    };
  const safe = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (e) {
      void vscode.window.showErrorMessage((e as Error).message);
    }
  };

  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, ".smart/.runs/*.json"));
  const srcWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, ".smart/{agents,skills,playbooks,knowledge}/**"));
  let t: NodeJS.Timeout | undefined;
  const soon = () => {
    clearTimeout(t);
    t = setTimeout(() => void work.reload(), 200);
  };

  ctx.subscriptions.push(
    out,
    status,
    watcher,
    srcWatcher,
    watcher.onDidChange(soon),
    watcher.onDidCreate(soon),
    watcher.onDidDelete(soon),
    srcWatcher.onDidChange(() => void sources.reload()),
    srcWatcher.onDidCreate(() => void sources.reload()),
    srcWatcher.onDidDelete(() => void sources.reload()),
    vscode.window.registerTreeDataProvider("smart.work", work),
    vscode.window.registerTreeDataProvider("smart.sources", sources),
    vscode.workspace.registerTextDocumentContentProvider("smart-base", new BaseContent()),
    vscode.window.onDidCloseTerminal((term) => {
      for (const [id, x] of terminals) if (x === term) terminals.delete(id);
    }),
    vscode.commands.registerCommand("smart.newSession", safe(newSession)),
    vscode.commands.registerCommand("smart.openTerminal", guard(openTerminal)),
    vscode.commands.registerCommand("smart.review", guard(review)),
    vscode.commands.registerCommand("smart.requestChanges", guard(requestChanges)),
    vscode.commands.registerCommand("smart.done", guard(done)),
    vscode.commands.registerCommand("smart.search", safe(search)),
    vscode.commands.registerCommand("smart.refresh", safe(async () => void (await Promise.all([work.reload(), sources.reload()])))),
  );
  void work.reload();
  void sources.reload();
}

export function deactivate() {
  // Terminals are only views: sessions keep running in smartd.
}
