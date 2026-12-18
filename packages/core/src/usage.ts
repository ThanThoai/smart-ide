/**
 * Skill and knowledge usage: a local usage log plus the dashboard statistics built from it.
 *
 * Sources (all local to the workspace, nothing leaves the machine):
 * - `.smart/.runs/<id>.json` + `<id>.events.jsonl`: sessions, their tool calls
 *   (`load_skill`, `read_skill_file`, `search_knowledge`, `read_knowledge`) and answer text
 *   (`[kb:…]` citations);
 * - `.smart/.runs/usage.jsonl`, written by smartd: which knowledge entries a search returned
 *   (`kb_search`), which were auto-injected into a prompt (`kb_inject`), skill loads and reads
 *   seen by the MCP server;
 * - threads (`.smart/threads/`) and playbook runs for answer-format checks and playbook ids.
 *
 * Definitions (per session in the time range):
 * - uses skills: called `load_skill` / `read_skill_file`, or ran a playbook step that declares `skills:`;
 * - uses knowledge: searched or read the knowledge base, got entries auto-injected, or cited `[kb:…]`;
 * - cites knowledge: its answer text contains `[kb:…]`;
 * - citation rate: sessions that cite / sessions that use knowledge.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ThreadStore } from "./docs.js";
import type { AnswerCheck } from "./answers.js";
import type { Registry } from "./registry.js";
import type { RunRecord } from "./playbookRunner.js";
import { SessionStore, type SessionRecord } from "./session/store.js";

export type UsageKind = "skill_load" | "skill_file" | "kb_search" | "kb_read" | "kb_inject";

export interface UsageEvent {
  at: string;
  kind: UsageKind;
  /** Skill names, or knowledge doc ids (`conventions/redis`). */
  ids: string[];
  session?: string;
  agent?: string;
  query?: string;
  via: "mcp" | "hook" | "prompt";
}

export const usageFile = (root: string) => join(root, ".smart", ".runs", "usage.jsonl");

/** Append to the usage log; never throws (logging must not break a tool call or a hook). */
export function logUsage(root: string, e: Omit<UsageEvent, "at">): void {
  try {
    mkdirSync(join(root, ".smart", ".runs"), { recursive: true });
    appendFileSync(usageFile(root), JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
  } catch {
    /* read-only workspace: skip */
  }
}

/** Knowledge doc ids cited as `[kb:<id>#<section>]` (or `kb:<id>`) in a text. */
export function citationsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\[?kb:([\w./-]+?)(?:#[^\]\s,;)]*)?(?=[\]\s,;)]|$)/g)) out.add(m[1]!.replace(/[./-]+$/, ""));
  return [...out];
}

export function readUsageLog(root: string): UsageEvent[] {
  const f = usageFile(root);
  if (!existsSync(f)) return [];
  const out: UsageEvent[] = [];
  for (const l of readFileSync(f, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as UsageEvent);
    } catch {
      /* torn line */
    }
  }
  return out;
}

// ---------------------------------------------------------------- statistics

export interface StatsFilter {
  /** Last N days (default 30); 0 = everything. */
  days?: number;
  agent?: string;
  cli?: string;
  playbook?: string;
  now?: Date;
}

export interface Rate {
  n: number;
  of: number;
  /** n / of, 0 when `of` is 0. */
  rate: number;
}

export interface SkillStat {
  id: string;
  description?: string;
  scope?: string;
  path?: string;
  /** Load calls (`load_skill` + `read_skill_file`). */
  loads: number;
  /** Sessions that loaded it or ran a step declaring it. */
  sessions: number;
  /** Steps that declare it (`skills:`), counted per session. */
  declared: number;
  agents: string[];
  lastUsed?: string;
  /** In the registry (false: used but since deleted). */
  known: boolean;
}

export interface KnowledgeStat {
  id: string;
  title?: string;
  status?: string;
  updated?: string;
  path?: string;
  /** Times returned by `search_knowledge`. */
  retrieved: number;
  injected: number;
  read: number;
  cited: number;
  sessions: number;
  lastUsed?: string;
  known: boolean;
}

export interface GroupStat {
  key: string;
  cli?: string;
  sessions: number;
  skill: Rate;
  knowledge: Rate;
  citation: Rate;
  format: Rate;
  costUsd: number;
}

export interface DayStat {
  date: string;
  sessions: number;
  skill: number;
  knowledge: number;
  cited: number;
}

export interface UsageStats {
  range: { from?: string; to: string; days: number };
  filter: StatsFilter;
  options: { agents: string[]; clis: string[]; playbooks: string[] };
  overview: {
    sessions: number;
    costUsd: number;
    skill: Rate;
    knowledge: Rate;
    citation: Rate;
    format: Rate;
    skillsUsed: Rate;
    knowledgeUsed: Rate;
    /** Whether the usage log exists: without it, search results and auto-inject are not counted. */
    usageLog: boolean;
  };
  daily: DayStat[];
  skills: SkillStat[];
  knowledge: KnowledgeStat[];
  agents: GroupStat[];
  playbooks: GroupStat[];
}

const rate = (n: number, of: number): Rate => ({ n, of, rate: of ? Math.round((n / of) * 1000) / 1000 : 0 });
const toolName = (name: string) => name.replace(/^mcp__smart__/, "").replace(/^smart[._]/, "");
const docId = (id: string) => id.replace(/^kb:/, "").replace(/#.*$/, "");

interface SessionFacts {
  rec: SessionRecord;
  playbook?: string;
  skills: Map<string, { loads: number; declared: boolean }>;
  kb: Map<string, { retrieved: number; injected: number; read: number; cited: number }>;
  searched: boolean;
  cited: boolean;
  format?: AnswerCheck[];
}

function listRuns(root: string): RunRecord[] {
  const d = join(root, ".smart", ".runs", "playbooks");
  if (!existsSync(d)) return [];
  const out: RunRecord[] = [];
  for (const f of readdirSync(d).filter((x) => x.endsWith(".json"))) {
    try {
      out.push(JSON.parse(readFileSync(join(d, f), "utf8")) as RunRecord);
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Build the dashboard statistics for a workspace. `registry` supplies the skill / knowledge catalogue. */
export function usageStats(root: string, registry: Registry, filter: StatsFilter = {}): UsageStats {
  const now = filter.now ?? new Date();
  const days = filter.days ?? 30;
  const from = days > 0 ? new Date(now.getTime() - days * 86_400_000) : undefined;
  const store = new SessionStore(root);
  const runs = listRuns(root);
  const runOf = new Map(runs.map((r) => [r.id, r]));
  const all = store.list();
  const playbookOf = (s: SessionRecord) => (s.runId ? runOf.get(s.runId)?.playbook : undefined);
  const options = {
    agents: [...new Set(all.map((s) => s.agent))].sort(),
    clis: [...new Set(all.map((s) => s.cli))].sort(),
    playbooks: [...new Set(all.map(playbookOf).filter((x): x is string => !!x))].sort(),
  };
  const inRange = all.filter((s) => {
    if (from && new Date(s.createdAt) < from) return false;
    if (filter.agent && s.agent !== filter.agent) return false;
    if (filter.cli && s.cli !== filter.cli) return false;
    if (filter.playbook && playbookOf(s) !== filter.playbook) return false;
    return true;
  });

  // answer-format checks: threads (by session) and playbook steps (by session ids)
  const formats = new Map<string, AnswerCheck[]>();
  const addFormat = (session: string, c: AnswerCheck) => (formats.get(session) ?? formats.set(session, []).get(session)!).push(c);
  for (const t of new ThreadStore(root).all()) if (t.format) addFormat(t.session, t.format);
  for (const r of runs) for (const st of r.steps) if (st.format) for (const sid of st.sessionIds.slice(-1)) addFormat(sid, st.format);

  const log = readUsageLog(root);
  const logBySession = new Map<string, UsageEvent[]>();
  for (const e of log) if (e.session) (logBySession.get(e.session) ?? logBySession.set(e.session, []).get(e.session)!).push(e);

  const facts: SessionFacts[] = inRange.map((rec) => {
    const f: SessionFacts = { rec, playbook: playbookOf(rec), skills: new Map(), kb: new Map(), searched: false, cited: false, format: formats.get(rec.id) };
    const sk = (id: string) => f.skills.get(id) ?? f.skills.set(id, { loads: 0, declared: false }).get(id)!;
    const kb = (id: string) => f.kb.get(docId(id)) ?? f.kb.set(docId(id), { retrieved: 0, injected: 0, read: 0, cited: 0 }).get(docId(id))!;
    // playbook steps tell the agent which skills to use
    const declared = /Dùng skill: ([^\n(]+)\(tải bằng tool load_skill\)/.exec(rec.prompt ?? "");
    if (declared) for (const s of declared[1]!.split(",").map((x) => x.trim()).filter(Boolean)) sk(s).declared = true;
    let text = "";
    for (const e of store.events(rec.id)) {
      if (e.type === "text_delta") text += e.text + "\n";
      if (e.type !== "tool_call") continue;
      const name = toolName(e.name);
      const args = (e.args ?? {}) as Record<string, unknown>;
      if ((name === "load_skill" || name === "read_skill_file") && typeof args.name === "string") sk(args.name).loads++;
      if (name === "search_knowledge") f.searched = true;
      if (name === "read_knowledge" && typeof args.id === "string") kb(args.id).read++;
    }
    for (const e of logBySession.get(rec.id) ?? []) {
      if (e.kind === "kb_search") {
        f.searched = true;
        for (const id of e.ids) kb(id).retrieved++;
      }
      if (e.kind === "kb_inject") for (const id of e.ids) kb(id).injected++;
    }
    for (const id of citationsIn(text)) {
      kb(id).cited++;
      f.cited = true;
    }
    return f;
  });

  const usesSkill = (f: SessionFacts) => f.skills.size > 0;
  const usesKb = (f: SessionFacts) => f.searched || f.kb.size > 0;
  const formatRate = (fs: SessionFacts[]) => {
    const checks = fs.flatMap((f) => f.format ?? []);
    return rate(checks.filter((c) => c.ok).length, checks.length);
  };
  const group = (key: string, fs: SessionFacts[], cli?: string): GroupStat => ({
    key,
    cli,
    sessions: fs.length,
    skill: rate(fs.filter(usesSkill).length, fs.length),
    knowledge: rate(fs.filter(usesKb).length, fs.length),
    citation: rate(fs.filter((f) => f.cited).length, fs.filter(usesKb).length),
    format: formatRate(fs),
    costUsd: Math.round(fs.reduce((a, f) => a + (f.rec.usage?.costUsd ?? 0), 0) * 10000) / 10000,
  });

  // per skill
  const skills = new Map<string, SkillStat>();
  for (const r of registry.list("skill")) {
    skills.set(r.id, { id: r.id, description: String(r.frontmatter.description ?? ""), scope: r.scope, path: r.path, loads: 0, sessions: 0, declared: 0, agents: [], known: true });
  }
  // per knowledge doc
  const kbs = new Map<string, KnowledgeStat>();
  for (const r of registry.list("knowledge")) {
    const fm = r.frontmatter as { title?: string; status?: string; updated?: unknown };
    const updated = fm.updated instanceof Date ? fm.updated.toISOString().slice(0, 10) : fm.updated ? String(fm.updated) : undefined;
    kbs.set(r.id, { id: r.id, title: fm.title, status: fm.status ?? "current", updated, path: r.path, retrieved: 0, injected: 0, read: 0, cited: 0, sessions: 0, known: true });
  }
  const later = (a: string | undefined, b: string) => (!a || b > a ? b : a);
  for (const f of facts) {
    for (const [id, u] of f.skills) {
      const s = skills.get(id) ?? skills.set(id, { id, loads: 0, sessions: 0, declared: 0, agents: [], known: false }).get(id)!;
      s.loads += u.loads;
      s.sessions++;
      if (u.declared) s.declared++;
      if (!s.agents.includes(f.rec.agent)) s.agents.push(f.rec.agent);
      s.lastUsed = later(s.lastUsed, f.rec.createdAt);
    }
    for (const [id, u] of f.kb) {
      const k = kbs.get(id) ?? kbs.set(id, { id, retrieved: 0, injected: 0, read: 0, cited: 0, sessions: 0, known: false }).get(id)!;
      k.retrieved += u.retrieved;
      k.injected += u.injected;
      k.read += u.read;
      k.cited += u.cited;
      k.sessions++;
      k.lastUsed = later(k.lastUsed, f.rec.createdAt);
    }
  }

  // daily series
  const byDay = new Map<string, DayStat>();
  const dayKey = (d: Date) => d.toISOString().slice(0, 10);
  if (from && days <= 120) for (let t = from.getTime() + 86_400_000; t <= now.getTime() + 1; t += 86_400_000) byDay.set(dayKey(new Date(t)), { date: dayKey(new Date(t)), sessions: 0, skill: 0, knowledge: 0, cited: 0 });
  for (const f of facts) {
    const k = f.rec.createdAt.slice(0, 10);
    const d = byDay.get(k) ?? byDay.set(k, { date: k, sessions: 0, skill: 0, knowledge: 0, cited: 0 }).get(k)!;
    d.sessions++;
    if (usesSkill(f)) d.skill++;
    if (usesKb(f)) d.knowledge++;
    if (f.cited) d.cited++;
  }

  const byKey = <K extends string | undefined>(key: (f: SessionFacts) => K) => {
    const m = new Map<string, SessionFacts[]>();
    for (const f of facts) {
      const k = key(f);
      if (k) (m.get(k) ?? m.set(k, []).get(k)!).push(f);
    }
    return m;
  };
  const agents = [...byKey((f) => f.rec.agent)].map(([k, fs]) => group(k, fs, [...new Set(fs.map((f) => f.rec.cli))].join(", "))).sort((a, b) => b.sessions - a.sessions);
  const playbooks = [...byKey((f) => f.playbook)].map(([k, fs]) => group(k, fs)).sort((a, b) => b.sessions - a.sessions);
  const skillList = [...skills.values()].sort((a, b) => b.sessions - a.sessions || b.loads - a.loads || a.id.localeCompare(b.id));
  const kbList = [...kbs.values()].sort((a, b) => b.sessions - a.sessions || b.cited - a.cited || a.id.localeCompare(b.id));
  const o = group("all", facts);
  return {
    range: { from: from?.toISOString(), to: now.toISOString(), days },
    filter,
    options,
    overview: {
      sessions: o.sessions,
      costUsd: o.costUsd,
      skill: o.skill,
      knowledge: o.knowledge,
      citation: o.citation,
      format: o.format,
      skillsUsed: rate(skillList.filter((s) => s.known && s.sessions > 0).length, skillList.filter((s) => s.known).length),
      knowledgeUsed: rate(kbList.filter((k) => k.known && k.sessions > 0).length, kbList.filter((k) => k.known).length),
      usageLog: existsSync(usageFile(root)),
    },
    daily: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
    skills: skillList,
    knowledge: kbList,
    agents,
    playbooks,
  };
}
