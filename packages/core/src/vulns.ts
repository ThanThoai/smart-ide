/**
 * §4.6 `vuln-db` source: `check_vulnerabilities(packages?)` through the OSV API (api.osv.dev).
 * Only package name, version and ecosystem leave the machine, and only when the source is
 * enabled (`enabled: true`) in config.yaml.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface PackageRef {
  name: string;
  version: string;
  ecosystem: string;
}

export interface Vulnerability {
  package: string;
  version: string;
  id: string;
  aliases: string[];
  summary?: string;
  severity?: string;
  fixed: string[];
  /** Set when the advisory's details were not fetched (more than `OSV_MAX_DETAILS` advisories): only `id` is reliable. */
  partial?: true;
}

type Fetcher = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

const add = (out: Map<string, PackageRef>, name: string, version: string) => {
  if (name && /^\d/.test(version)) out.set(`${name}@${version}`, { name, version, ecosystem: "npm" });
};

/** `name@version` (also scoped `@scope/name@version`) → [name, version]. */
function splitSpec(spec: string): [string, string] | undefined {
  const at = spec.lastIndexOf("@");
  return at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : undefined;
}

function fromPackageLock(text: string, out: Map<string, PackageRef>) {
  const j = JSON.parse(text) as { packages?: Record<string, { version?: string }> };
  for (const [k, v] of Object.entries(j.packages ?? {})) {
    if (!k.startsWith("node_modules/") || !v.version) continue;
    add(out, k.slice(k.lastIndexOf("node_modules/") + 13), v.version);
  }
}

/** pnpm-lock.yaml: keys of `packages` are `name@1.2.3` (v9), `/name@1.2.3(peer)` (v6) or `/name/1.2.3_peer` (v5). */
function fromPnpmLock(text: string, out: Map<string, PackageRef>) {
  const j = parseYaml(text) as { packages?: Record<string, unknown> } | null;
  for (const raw of Object.keys(j?.packages ?? {})) {
    const key = raw.replace(/^\//, "").replace(/\(.*$/, "");
    // Name first (`@scope/name` or `name`), so an `@` inside a v5 peer suffix is not taken as the separator.
    const m = /^((?:@[^/@]+\/)?[^/@]+)@(\d[^_]*)/.exec(key) ?? /^((?:@[^/@]+\/)?[^/@]+)\/(\d[^_/]*)/.exec(key);
    if (m) add(out, m[1]!, m[2]!);
  }
}

/** yarn.lock, classic (`"name@^1":` + `version "1.2.3"`) and berry (`"name@npm:^1":` + `version: 1.2.3`). */
function fromYarnLock(text: string, out: Map<string, PackageRef>) {
  let name: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S.*:\s*$/.test(line) && !line.startsWith("#")) {
      const first = line.replace(/:\s*$/, "").split(",")[0]!.trim().replace(/^"|"$/g, "");
      name = splitSpec(first)?.[0];
      if (name === "__metadata") name = undefined;
    } else if (name) {
      const m = /^\s+version:?\s+"?([^"\s]+)"?\s*$/.exec(line);
      if (m) {
        add(out, name, m[1]!);
        name = undefined;
      }
    }
  }
}

/**
 * npm-ecosystem dependencies of a project: package-lock.json (v2/v3), pnpm-lock.yaml or
 * yarn.lock, else the exact versions in package.json.
 */
export function readNpmPackages(dir: string): PackageRef[] {
  const out = new Map<string, PackageRef>();
  const file = (n: string) => join(dir, n);
  const read = (n: string) => readFileSync(file(n), "utf8");
  if (existsSync(file("package-lock.json"))) fromPackageLock(read("package-lock.json"), out);
  else if (existsSync(file("pnpm-lock.yaml"))) fromPnpmLock(read("pnpm-lock.yaml"), out);
  else if (existsSync(file("yarn.lock"))) fromYarnLock(read("yarn.lock"), out);
  else if (existsSync(file("package.json"))) {
    const j = JSON.parse(read("package.json")) as Record<string, Record<string, string> | undefined>;
    for (const deps of [j.dependencies, j.devDependencies]) for (const [name, range] of Object.entries(deps ?? {})) if (/^\d+\.\d+\.\d+/.test(range)) add(out, name, range);
  }
  return [...out.values()];
}

/** OSV accepts at most 1000 queries per `querybatch` call. */
const OSV_BATCH = 1000;
/** Detail lookups are one request per advisory; beyond this many the entries are marked `partial`. */
export const OSV_MAX_DETAILS = 50;

export async function checkVulnerabilities(packages: PackageRef[], fetcher: Fetcher = fetch as unknown as Fetcher, api = "https://api.osv.dev"): Promise<Vulnerability[]> {
  if (!packages.length) return [];
  const batch: { results: { vulns?: { id: string }[] }[] } = { results: [] };
  for (let i = 0; i < packages.length; i += OSV_BATCH) {
    const res = await fetcher(`${api}/v1/querybatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // Only the fields declared in `send:` (§4.6): name, version, ecosystem.
      body: JSON.stringify({ queries: packages.slice(i, i + OSV_BATCH).map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })) }),
    });
    if (!res.ok) throw new Error(`OSV trả lỗi ${res.status}`);
    const part = (await res.json()) as { results?: { vulns?: { id: string }[] }[] };
    batch.results.push(...(part.results ?? []));
  }
  const out: Vulnerability[] = [];
  const details = new Map<string, any>();
  for (let i = 0; i < batch.results.length && i < packages.length; i++) {
    const pkg = packages[i]!;
    for (const v of batch.results[i]!.vulns ?? []) {
      if (!details.has(v.id) && details.size < OSV_MAX_DETAILS) {
        const d = await fetcher(`${api}/v1/vulns/${encodeURIComponent(v.id)}`);
        details.set(v.id, d.ok ? await d.json() : {});
      }
      const known = details.has(v.id);
      const d = details.get(v.id) ?? {};
      const fixed: string[] = [];
      for (const a of d.affected ?? []) {
        if (a.package?.name !== pkg.name) continue;
        for (const r of a.ranges ?? []) for (const e of r.events ?? []) if (e.fixed) fixed.push(e.fixed);
      }
      out.push({
        package: pkg.name,
        version: pkg.version,
        id: v.id,
        aliases: d.aliases ?? [],
        summary: d.summary,
        severity: d.database_specific?.severity ?? d.severity?.[0]?.score,
        fixed: [...new Set(fixed)],
        ...(known ? {} : { partial: true as const }),
      });
    }
  }
  return out;
}
