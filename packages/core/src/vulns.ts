/**
 * §4.6 `vuln-db` source: `check_vulnerabilities(packages?)` through the OSV API (api.osv.dev).
 * Only package name, version and ecosystem leave the machine, and only when the source is
 * enabled (`enabled: true`) in config.yaml.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
}

type Fetcher = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<any> }>;

/** npm dependencies from package-lock.json (lockfile v2/v3), else exact versions in package.json. */
export function readNpmPackages(dir: string): PackageRef[] {
  const lock = join(dir, "package-lock.json");
  const out = new Map<string, PackageRef>();
  if (existsSync(lock)) {
    const j = JSON.parse(readFileSync(lock, "utf8")) as { packages?: Record<string, { version?: string }> };
    for (const [k, v] of Object.entries(j.packages ?? {})) {
      if (!k.startsWith("node_modules/") || !v.version) continue;
      const name = k.slice(k.lastIndexOf("node_modules/") + 13);
      out.set(`${name}@${v.version}`, { name, version: v.version, ecosystem: "npm" });
    }
  } else if (existsSync(join(dir, "package.json"))) {
    const j = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const deps of [j.dependencies, j.devDependencies]) {
      for (const [name, range] of Object.entries(deps ?? {})) {
        if (/^\d+\.\d+\.\d+/.test(range)) out.set(`${name}@${range}`, { name, version: range, ecosystem: "npm" });
      }
    }
  }
  return [...out.values()];
}

export async function checkVulnerabilities(packages: PackageRef[], fetcher: Fetcher = fetch as unknown as Fetcher, api = "https://api.osv.dev"): Promise<Vulnerability[]> {
  if (!packages.length) return [];
  const res = await fetcher(`${api}/v1/querybatch`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Only the fields declared in `send:` (§4.6): name, version, ecosystem.
    body: JSON.stringify({ queries: packages.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })) }),
  });
  if (!res.ok) throw new Error(`OSV trả lỗi ${res.status}`);
  const batch = (await res.json()) as { results: { vulns?: { id: string }[] }[] };
  const out: Vulnerability[] = [];
  const details = new Map<string, any>();
  for (let i = 0; i < batch.results.length; i++) {
    const pkg = packages[i]!;
    for (const v of batch.results[i]!.vulns ?? []) {
      if (!details.has(v.id) && details.size < 50) {
        const d = await fetcher(`${api}/v1/vulns/${encodeURIComponent(v.id)}`);
        details.set(v.id, d.ok ? await d.json() : {});
      }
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
      });
    }
  }
  return out;
}
