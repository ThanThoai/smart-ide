export type ResourceType = "agent" | "skill" | "playbook" | "knowledge";
export type Scope = "workspace" | "team" | "user";

export interface Diagnostic {
  path: string;
  line?: number;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface Resource {
  type: ResourceType;
  scope: Scope;
  /** Source collection the resource belongs to (§4.6). Local scopes use the scope name. */
  source: string;
  /** Short id: agent/playbook id, skill name, or knowledge path without `.md`. */
  id: string;
  /** `<type>:<scope>/<id>` (§4.1). */
  fullId: string;
  path: string;
  title: string;
  tags: string[];
  frontmatter: Record<string, unknown>;
  body: string;
  bodyStartLine: number;
  mtime: number;
}
