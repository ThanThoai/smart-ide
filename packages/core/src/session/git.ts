import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, join } from "node:path";

export class GitError extends Error {
  constructor(readonly args: string[], readonly stderr: string, readonly status: number | null) {
    super(`git ${args.join(" ")}: ${stderr.trim() || `exit ${status}`}`);
  }
}

export function git(cwd: string, args: string[], opts: { input?: string } = {}): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      input: opts.input,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    const err = e as { stderr?: string; status?: number | null };
    throw new GitError(args, String(err.stderr ?? ""), err.status ?? null);
  }
}

export function tryGit(cwd: string, args: string[]): string | undefined {
  try {
    return git(cwd, args).trim();
  } catch {
    return undefined;
  }
}

export interface RepoInfo {
  root: string;
  /** Current branch, or undefined when HEAD is detached. */
  branch?: string;
  head: string;
  remotes: string[];
}

/** Returns undefined when `dir` is not inside a git repo or the repo has no commit yet. */
export function repoInfo(dir: string): RepoInfo | undefined {
  const root = tryGit(dir, ["rev-parse", "--show-toplevel"]);
  if (!root) return undefined;
  const head = tryGit(root, ["rev-parse", "--verify", "-q", "HEAD"]);
  if (!head) return undefined;
  const branch = tryGit(root, ["symbolic-ref", "--short", "-q", "HEAD"]) || undefined;
  const remotes = (tryGit(root, ["remote"]) ?? "").split("\n").filter(Boolean);
  return { root: realpathSync(root), branch, head, remotes };
}

/** Stable id for a repo: `<dirname>-<hash of real path>`. */
export function repoId(root: string): string {
  const real = realpathSync(root);
  return `${basename(real).replace(/[^\w.-]/g, "_")}-${createHash("sha1").update(real).digest("hex").slice(0, 8)}`;
}

export function worktreePath(home: string, root: string, sessionId: string): string {
  return join(home, "worktrees", repoId(root), sessionId);
}

export function createWorktree(root: string, path: string, branch: string, base: string): void {
  git(root, ["worktree", "add", "-b", branch, path, base]);
}

export function removeWorktree(root: string, path: string, opts: { deleteBranch?: string } = {}): void {
  tryGit(root, ["worktree", "remove", "--force", path]);
  tryGit(root, ["worktree", "prune"]);
  if (opts.deleteBranch) tryGit(root, ["branch", "-D", opts.deleteBranch]);
}

/** Stage untracked files as intent-to-add so they show up in `git diff <base>`. */
function intentToAdd(cwd: string) {
  tryGit(cwd, ["add", "-A", "-N", "."]);
}

export interface ChangedFile {
  status: string;
  path: string;
}

/** Everything the session changed relative to `base`: commits on the branch plus uncommitted edits. */
export function changedFiles(cwd: string, base: string): ChangedFile[] {
  intentToAdd(cwd);
  return git(cwd, ["diff", "--name-status", "--no-renames", base])
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [status, ...p] = l.split("\t");
      return { status: status!, path: p.join("\t") };
    });
}

export function diff(cwd: string, base: string, opts: { stat?: boolean } = {}): string {
  intentToAdd(cwd);
  return git(cwd, ["diff", ...(opts.stat ? ["--stat"] : []), base]);
}

/** Commit all pending changes; returns false when there was nothing to commit. */
export function commitAll(cwd: string, message: string): boolean {
  git(cwd, ["add", "-A"]);
  if (tryGit(cwd, ["diff", "--cached", "--quiet"]) !== undefined) return false;
  git(cwd, ["commit", "-q", "-m", message]);
  return true;
}
