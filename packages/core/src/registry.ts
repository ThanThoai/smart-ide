import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  AgentFrontmatter,
  KnowledgeFrontmatter,
  PlaybookFrontmatter,
  SkillFrontmatter,
  SmartConfig,
} from "@smart-ide/schemas";
import { parseFrontmatter } from "./frontmatter.js";
import { parsePlaybookBody } from "./playbook.js";
import { unenforcedDenies } from "./session/adapters.js";
import { readSourceState, sourceFiles } from "./sources.js";
import type { Diagnostic, Resource, ResourceType, Scope } from "./types.js";

export interface RegistryOptions {
  /** User scope directory (§4.1). Default `~/.smart`; `null` disables it. */
  userDir?: string | null;
}

export interface ScopeRoot {
  scope: Scope;
  source: string;
  dir: string;
}

/** Scopes in priority order: workspace > team > user (§4.1). */
const PRIORITY: Record<Scope, number> = { workspace: 0, team: 1, user: 2 };

export class Registry {
  readonly resources: Resource[] = [];
  readonly diagnostics: Diagnostic[] = [];
  config: SmartConfig = {};
  readonly roots: ScopeRoot[] = [];

  constructor(
    readonly workspaceRoot: string,
    private readonly opts: RegistryOptions = {},
  ) {}

  get smartDir(): string {
    return join(this.workspaceRoot, ".smart");
  }

  load(): this {
    this.resources.length = 0;
    this.diagnostics.length = 0;
    this.roots.length = 0;
    this.loadConfig();
    this.roots.push({ scope: "workspace", source: "workspace", dir: this.smartDir });
    for (const entry of this.config.team_sources ?? []) {
      if (/^(git@|https?:\/\/|ssh:\/\/)/.test(entry)) {
        this.diagnostics.push({
          path: join(this.smartDir, "config.yaml"),
          severity: "info",
          message: `team_sources "${entry}": đồng bộ git chưa được hỗ trợ ở M2; hãy clone về và trỏ đường dẫn cục bộ`,
        });
        continue;
      }
      const dir = isAbsolute(entry) ? entry : resolve(this.workspaceRoot, entry);
      const smart = existsSync(join(dir, ".smart")) ? join(dir, ".smart") : dir;
      this.roots.push({ scope: "team", source: `team:${basename(dir)}`, dir: smart });
    }
    const sourced: Resource[] = [];
    for (const [name, src] of Object.entries(this.config.sources ?? {})) {
      if (src.type === "git" && !readSourceState(this.workspaceRoot, name)) {
        this.diagnostics.push({
          path: join(this.smartDir, "config.yaml"),
          severity: "info",
          message: `bộ nguồn "${name}" (git) chưa đồng bộ: chạy \`smart sources sync ${name}\``,
        });
        continue;
      }
      if (src.type !== "git" && src.type !== "path") continue;
      const root: ScopeRoot = { scope: src.trust === "workspace" ? "workspace" : "team", source: name, dir: this.smartDir };
      for (const f of sourceFiles(this.workspaceRoot, name, src)) {
        const r = this.loadFile("knowledge", root, f.path, f.id);
        if (!r) continue;
        r.tags = [...new Set([...(src.default_tags ?? []), ...r.tags])];
        r.frontmatter = { ...r.frontmatter, ...(src.license ? { license: src.license } : {}), origin: f.origin, trust: src.trust };
        r.fullId = `knowledge:${name}/${f.id}`;
        sourced.push(r);
      }
    }
    const userDir = this.opts.userDir === undefined ? join(homedir(), ".smart") : this.opts.userDir;
    if (userDir && resolve(userDir) !== resolve(this.smartDir)) {
      this.roots.push({ scope: "user", source: "user", dir: userDir });
    }

    const all: Resource[] = [];
    for (const root of this.roots) all.push(...this.loadRoot(root));
    all.push(...sourced);

    // Resolve precedence on (type, id).
    const best = new Map<string, Resource>();
    for (const r of all) {
      const key = `${r.type}:${r.id}`;
      const prev = best.get(key);
      if (!prev) best.set(key, r);
      else {
        const [win, lose] = PRIORITY[r.scope] < PRIORITY[prev.scope] ? [r, prev] : [prev, r];
        best.set(key, win);
        if (win.scope === lose.scope) {
          this.diagnostics.push({ path: lose.path, severity: "error", message: `trùng id "${r.id}" với ${win.path}` });
        } else {
          this.diagnostics.push({
            path: lose.path,
            severity: "info",
            message: `bị ghi đè bởi ${win.fullId} (phạm vi ${win.scope} ưu tiên hơn)`,
          });
        }
      }
    }
    this.resources.push(...best.values());
    this.crossCheck();
    return this;
  }

  get(type: ResourceType, id: string): Resource | undefined {
    const bare = id.includes(":") ? id.slice(id.indexOf("/") + 1) : id;
    return this.resources.find((r) => r.type === type && (r.id === bare || r.fullId === id));
  }

  list(type: ResourceType): Resource[] {
    return this.resources.filter((r) => r.type === type);
  }

  private loadConfig() {
    const p = join(this.smartDir, "config.yaml");
    if (!existsSync(p)) return;
    try {
      const r = SmartConfig.safeParse(parseYaml(readFileSync(p, "utf8")) ?? {});
      if (r.success) this.config = r.data;
      else for (const i of r.error.issues) this.diagnostics.push({ path: p, severity: "error", message: `${i.path.join(".")}: ${i.message}` });
    } catch (e) {
      this.diagnostics.push({ path: p, severity: "error", message: `YAML lỗi: ${(e as Error).message}` });
    }
  }

  private loadRoot(root: ScopeRoot): Resource[] {
    const out: Resource[] = [];
    const add = (type: ResourceType, path: string, defaultId: string) => {
      const r = this.loadFile(type, root, path, defaultId);
      if (r) out.push(r);
    };
    for (const f of listFiles(join(root.dir, "agents"), (n) => n.endsWith(".md"), false)) add("agent", f, basename(f, ".md"));
    for (const f of listFiles(join(root.dir, "playbooks"), (n) => n.endsWith(".md"), false)) add("playbook", f, basename(f, ".md"));
    for (const d of listDirs(join(root.dir, "skills"))) {
      const f = join(d, "SKILL.md");
      if (existsSync(f)) add("skill", f, basename(d));
    }
    const kdir = join(root.dir, "knowledge");
    for (const f of listFiles(kdir, (n) => n.endsWith(".md"), true)) {
      add("knowledge", f, relative(kdir, f).split(sep).join("/").replace(/\.md$/, ""));
    }
    return out;
  }

  private loadFile(type: ResourceType, root: ScopeRoot, path: string, defaultId: string): Resource | undefined {
    const text = readFileSync(path, "utf8");
    const fm = parseFrontmatter(text);
    const diag = (message: string, severity: Diagnostic["severity"] = "error", line = 1) =>
      this.diagnostics.push({ path, line, severity, message });
    if (fm.error) {
      diag(fm.error);
      if (type !== "knowledge") return undefined;
    }

    const schema = { agent: AgentFrontmatter, skill: SkillFrontmatter, playbook: PlaybookFrontmatter, knowledge: KnowledgeFrontmatter }[type];
    const parsed = schema.safeParse(fm.data);
    let data: Record<string, unknown> = fm.data;
    if (parsed.success) data = parsed.data as Record<string, unknown>;
    else {
      if (!fm.error) for (const i of parsed.error.issues) diag(`${i.path.join(".") || "frontmatter"}: ${i.message}`);
      if (type !== "knowledge") return undefined; // knowledge is still useful to search
    }

    let id = defaultId;
    if (type === "agent" || type === "playbook") id = typeof data.id === "string" ? data.id : defaultId;
    if (type === "skill") {
      id = typeof data.name === "string" ? data.name : defaultId;
      if (id !== defaultId) diag(`name "${id}" khác tên thư mục "${defaultId}"`, "warning");
    }
    if (type === "playbook") {
      const pb = parsePlaybookBody(fm.body, path, fm.bodyStartLine);
      this.diagnostics.push(...pb.diagnostics);
    }
    const title =
      (typeof data.title === "string" && data.title) ||
      (typeof data.name === "string" && data.name) ||
      /^#\s+(.+)$/m.exec(fm.body)?.[1]?.trim() ||
      id;
    const tags = Array.isArray(data.tags) ? data.tags.map(String) : [];
    return {
      type,
      scope: root.scope,
      source: root.source,
      id,
      fullId: `${type}:${root.scope}/${id}`,
      path,
      title,
      tags,
      frontmatter: data,
      body: fm.body,
      bodyStartLine: fm.bodyStartLine,
      mtime: statSync(path).mtimeMs,
    };
  }

  /** References between resources: agent → skill, playbook step → agent/skill. */
  private crossCheck() {
    const has = (t: ResourceType, id: string) => this.resources.some((r) => r.type === t && r.id === id);
    for (const a of this.list("agent")) {
      for (const s of (a.frontmatter.skills as string[] | undefined) ?? []) {
        if (!has("skill", s)) this.diagnostics.push({ path: a.path, severity: "warning", message: `skill "${s}" không tồn tại` });
      }
      // §7.4: a `deny` the CLI cannot enforce must be visible, not silently ignored.
      const fm = a.frontmatter as { runtime?: { cli?: string }; permissions?: Record<string, string> };
      const cli = fm.runtime?.cli ?? "claude-code";
      for (const k of unenforcedDenies(cli, fm.permissions)) {
        this.diagnostics.push({ path: a.path, severity: "warning", message: `permissions.${k}: deny không được CLI "${cli}" thực thi; agent vẫn có thể dùng quyền này` });
      }
    }
    for (const p of this.list("playbook")) {
      for (const step of parsePlaybookBody(p.body, p.path, p.bodyStartLine).steps) {
        if (!has("agent", step.config.agent)) {
          this.diagnostics.push({ path: p.path, line: step.line, severity: "warning", message: `bước "${step.id}": agent "${step.config.agent}" không tồn tại` });
        }
        for (const s of step.config.skills ?? []) {
          if (!has("skill", s)) this.diagnostics.push({ path: p.path, line: step.line, severity: "warning", message: `bước "${step.id}": skill "${s}" không tồn tại` });
        }
      }
    }
  }
}

function listDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => join(dir, d.name))
    .sort();
}

function listFiles(dir: string, keep: (name: string) => boolean, recursive: boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (d.name.startsWith(".")) continue;
    const p = join(dir, d.name);
    if (d.isDirectory() && recursive) out.push(...listFiles(p, keep, true));
    else if (d.isFile() && keep(d.name)) out.push(p);
  }
  return out.sort();
}

