/**
 * §4.6 external sources (M5): `git` sources are cloned read-only into
 * `.smart/.sources/<name>/<n>/` (gitignored) and `path` sources are read in place. Their
 * Markdown files become knowledge of that source, with its default tags, license and trust.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";
import type { SourceCollection } from "@smart-ide/schemas";
import { git } from "./session/git.js";

export interface SourceRepo {
  url: string;
  ref?: string;
  paths: string[];
}

export interface SourceState {
  name: string;
  syncedAt: string;
  repos: { url: string; ref?: string; commit: string; dir: string }[];
}

export function sourcesDir(root: string): string {
  return join(root, ".smart", ".sources");
}

export function reposOf(src: SourceCollection): SourceRepo[] {
  const paths = src.paths ?? ["**/*.md"];
  if (src.repos?.length) return src.repos.map((r) => ({ url: r.url, ref: r.ref ?? src.ref, paths: r.paths ?? paths }));
  return src.url ? [{ url: src.url, ref: src.ref, paths }] : [];
}

export function readSourceState(root: string, name: string): SourceState | undefined {
  const p = join(sourcesDir(root), name, "state.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as SourceState) : undefined;
}

const INTERVAL: Record<string, number> = { hourly: 3600e3, daily: 86400e3, weekly: 7 * 86400e3 };

/** Whether a source is due for sync by its `sync` schedule. `manual` is never due; never-synced always is. */
export function isDue(root: string, name: string, src: SourceCollection, now = Date.now()): boolean {
  const st = readSourceState(root, name);
  if (!st) return true;
  const every = INTERVAL[src.sync ?? "manual"];
  if (src.sync === "on_open") return true;
  return every !== undefined && now - Date.parse(st.syncedAt) >= every;
}

/**
 * Source URLs and refs come from `config.yaml`, which may belong to a repo the user just cloned.
 * Refuse anything git would read as an option, and remote helpers such as `ext::` that run commands.
 */
export function assertSafeGitSource(url: string, ref?: string): void {
  if (!url || url.startsWith("-") || /^[a-z0-9+.-]+::/i.test(url) || /[\x00-\x1f]/.test(url)) throw new Error(`URL bộ nguồn không hợp lệ: ${url}`);
  if (ref !== undefined && !/^[\w][\w./@-]*$/.test(ref)) throw new Error(`ref bộ nguồn không hợp lệ: ${ref}`);
}

/** Shallow clone (or refresh) every repo of a git source. Network access: only the configured URLs. */
export function syncGitSource(root: string, name: string, src: SourceCollection): SourceState {
  if (src.type !== "git") throw new Error(`Bộ nguồn "${name}" không phải loại git.`);
  if (!/^[\w.-]+$/.test(name)) throw new Error(`Tên bộ nguồn không hợp lệ: ${name}`);
  const base = join(sourcesDir(root), name);
  mkdirSync(base, { recursive: true });
  const repos = reposOf(src);
  if (!repos.length) throw new Error(`Bộ nguồn "${name}" chưa khai báo url hoặc repos.`);
  const state: SourceState = { name, syncedAt: new Date().toISOString(), repos: [] };
  repos.forEach((r, i) => {
    const dir = join(base, String(i));
    const ref = r.ref ?? "HEAD";
    assertSafeGitSource(r.url, r.ref);
    if (!existsSync(join(dir, ".git"))) {
      rmSync(dir, { recursive: true, force: true });
      git(base, ["clone", "--quiet", "--depth", "1", ...(r.ref ? ["--branch", r.ref] : []), "--", r.url, dir]);
    } else {
      git(dir, ["remote", "set-url", "origin", "--", r.url]);
      git(dir, ["fetch", "--quiet", "--depth", "1", "origin", ref]);
      git(dir, ["reset", "--quiet", "--hard", "FETCH_HEAD"]);
    }
    state.repos.push({ url: r.url, ref: r.ref, commit: git(dir, ["rev-parse", "HEAD"]).trim(), dir });
  });
  writeFileSync(join(base, "state.json"), JSON.stringify(state, null, 2));
  return state;
}

export interface SourceFile {
  /** Knowledge id: `<source>/<path inside the repo without .md>`. */
  id: string;
  path: string;
  /** Origin for citations, e.g. `https://github.com/OWASP/CheatSheetSeries@<commit>:cheatsheets/X.md`. */
  origin: string;
}

function walk(dir: string, base: string, out: string[]) {
  if (!existsSync(dir)) return;
  for (const n of readdirSync(dir)) {
    if (n === ".git" || n === "node_modules") continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, base, out);
    else out.push(relative(base, p).split(sep).join("/"));
  }
}

/** Markdown files that a git (synced) or path source contributes. */
export function sourceFiles(root: string, name: string, src: SourceCollection): SourceFile[] {
  const out: SourceFile[] = [];
  const collect = (dir: string, paths: string[], origin: (rel: string) => string, prefix: string) => {
    const match = picomatch(paths);
    const files: string[] = [];
    walk(dir, dir, files);
    for (const rel of files) {
      if (!rel.endsWith(".md") || !match(rel)) continue;
      out.push({ id: `${name}/${prefix}${rel.replace(/\.md$/, "")}`, path: join(dir, rel), origin: origin(rel) });
    }
  };
  if (src.type === "git") {
    const st = readSourceState(root, name);
    if (!st) return [];
    const repos = reposOf(src);
    st.repos.forEach((r, i) => collect(r.dir, repos[i]?.paths ?? ["**/*.md"], (rel) => `${r.url}@${r.commit.slice(0, 12)}:${rel}`, st.repos.length > 1 ? `${i}/` : ""));
  } else if (src.type === "path" && src.path) {
    const dir = isAbsolute(src.path) ? src.path : resolve(root, src.path);
    collect(dir, src.paths ?? ["**/*.md"], (rel) => `${dir}/${rel}`, "");
  }
  return out;
}
