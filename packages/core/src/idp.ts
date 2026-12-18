/**
 * §4.7 IDP (interface/contract) docs: structural checks of OpenAPI, AsyncAPI and protobuf
 * specs, and breaking-change warnings between two versions (working copy vs a git ref, or a
 * proposal's before/after). Deliberately small: it catches the changes that break callers,
 * it is not a full spec validator.
 */
import { parse as parseYaml } from "yaml";

export type SpecKind = "openapi" | "asyncapi" | "proto";

export interface SpecIssue {
  severity: "error" | "warning";
  message: string;
  /** 1-based line in the (new) file, when it could be located. */
  line?: number;
}

export function specKind(rel: string, text?: string): SpecKind | undefined {
  if (/\.proto$/.test(rel)) return "proto";
  if (/\.openapi\.(ya?ml|json)$/.test(rel) || /\bswagger\.(ya?ml|json)$/.test(rel)) return "openapi";
  if (/\.asyncapi\.(ya?ml|json)$/.test(rel)) return "asyncapi";
  if (text && /\.(ya?ml|json)$/.test(rel)) {
    if (/^\s*["']?(openapi|swagger)["']?\s*:/m.test(text)) return "openapi";
    if (/^\s*["']?asyncapi["']?\s*:/m.test(text)) return "asyncapi";
  }
  return undefined;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"] as const;

/** First line containing `needle` (after `after`), to place a marker. */
function lineOf(text: string, needle: string, after = 0): number | undefined {
  const lines = text.split("\n");
  for (let i = after; i < lines.length; i++) if (lines[i]!.includes(needle)) return i + 1;
  return undefined;
}

function parseDoc(text: string): { doc?: Obj; error?: SpecIssue } {
  try {
    const doc = parseYaml(text) as unknown;
    if (!isObj(doc)) return { error: { severity: "error", message: "Đặc tả phải là một object YAML/JSON." } };
    return { doc };
  } catch (e) {
    const linePos = (e as { linePos?: { line: number }[] }).linePos?.[0]?.line;
    return { error: { severity: "error", message: `YAML lỗi: ${(e as Error).message.split("\n")[0]}`, line: linePos } };
  }
}

/** Resolve a local `$ref` (`#/components/schemas/X`). */
function deref(root: Obj, v: unknown, depth = 0): unknown {
  if (!isObj(v) || typeof v.$ref !== "string" || depth > 20) return v;
  const ref = v.$ref;
  if (!ref.startsWith("#/")) return v;
  let cur: unknown = root;
  for (const part of ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (!isObj(cur)) return undefined;
    cur = cur[part];
  }
  return deref(root, cur, depth + 1);
}

function collectRefs(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach((x) => collectRefs(x, out));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) k === "$ref" && typeof x === "string" ? out.push(x) : collectRefs(x, out);
  return out;
}

// ---------------------------------------------------------------- structural checks

export function checkSpec(rel: string, text: string): SpecIssue[] {
  const kind = specKind(rel, text);
  if (!kind) return [];
  if (kind === "proto") return checkProto(text);
  const { doc, error } = parseDoc(text);
  if (error) return [error];
  const issues: SpecIssue[] = [];
  const need = (cond: boolean, message: string, needle?: string) => {
    if (!cond) issues.push({ severity: "error", message, line: needle ? lineOf(text, needle) : undefined });
  };
  const info = doc!.info;
  need(isObj(info), "Thiếu `info`.");
  if (isObj(info)) {
    need(typeof info.title === "string" && info.title.length > 0, "Thiếu `info.title`.", "info:");
    need(info.version !== undefined, "Thiếu `info.version`.", "info:");
  }
  for (const ref of collectRefs(doc)) {
    if (ref.startsWith("#/") && deref(doc!, { $ref: ref }) === undefined) issues.push({ severity: "error", message: `Không tìm thấy $ref ${ref}.`, line: lineOf(text, ref) });
  }
  if (kind === "openapi") {
    need(typeof doc!.openapi === "string" || doc!.swagger !== undefined, "Thiếu trường `openapi` (vd. 3.0.3).");
    const paths = doc!.paths;
    need(isObj(paths), "Thiếu `paths`.");
    const opIds = new Map<string, string>();
    if (isObj(paths)) {
      for (const [p, item] of Object.entries(paths)) {
        if (!p.startsWith("/")) issues.push({ severity: "error", message: `Path phải bắt đầu bằng "/": ${p}`, line: lineOf(text, p) });
        if (!isObj(item)) continue;
        const shared = Array.isArray(item.parameters) ? item.parameters : [];
        for (const m of METHODS) {
          const op = item[m];
          if (!isObj(op)) continue;
          const where = `${m.toUpperCase()} ${p}`;
          const at = lineOf(text, `${m}:`, (lineOf(text, p) ?? 1) - 1);
          if (!isObj(op.responses) || !Object.keys(op.responses).length) issues.push({ severity: "error", message: `${where}: thiếu \`responses\`.`, line: at });
          if (typeof op.operationId === "string") {
            const prev = opIds.get(op.operationId);
            if (prev) issues.push({ severity: "error", message: `operationId "${op.operationId}" trùng giữa ${prev} và ${where}.`, line: lineOf(text, op.operationId) });
            else opIds.set(op.operationId, where);
          } else issues.push({ severity: "warning", message: `${where}: nên có \`operationId\`.`, line: at });
          const params = [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])].map((x) => deref(doc!, x)).filter(isObj);
          for (const name of [...p.matchAll(/\{([^}]+)\}/g)].map((x) => x[1]!)) {
            const decl = params.find((x) => x.in === "path" && x.name === name);
            if (!decl) issues.push({ severity: "error", message: `${where}: tham số path {${name}} chưa khai báo trong \`parameters\`.`, line: at });
            else if (decl.required !== true) issues.push({ severity: "error", message: `${where}: tham số path {${name}} phải có required: true.`, line: lineOf(text, `name: ${name}`) ?? at });
          }
        }
      }
    }
  } else {
    need(typeof doc!.asyncapi === "string", "Thiếu trường `asyncapi` (vd. 2.6.0).");
    need(isObj(doc!.channels), "Thiếu `channels`.");
  }
  return issues;
}

// ---------------------------------------------------------------- breaking changes

interface SchemaCtx {
  root: Obj;
  text: string;
}

function typeOf(s: Obj): string | undefined {
  if (typeof s.type === "string") return s.format ? `${s.type}(${s.format as string})` : s.type;
  if (Array.isArray(s.type)) return s.type.join("|");
  return undefined;
}

/**
 * Compare two schemas. `dir` = "request": callers send it (new required fields, narrowed
 * enums and type changes break them); "response": callers read it (removed fields, type
 * changes and widened enums break them).
 */
function compareSchema(a: unknown, b: unknown, A: SchemaCtx, B: SchemaCtx, where: string, dir: "request" | "response", out: SpecIssue[], depth = 0) {
  const sa = deref(A.root, a);
  const sb = deref(B.root, b);
  if (!isObj(sa) || !isObj(sb) || depth > 8) return;
  const ta = typeOf(sa);
  const tb = typeOf(sb);
  if (ta && tb && ta !== tb) out.push({ severity: "warning", message: `${where}: đổi kiểu ${ta} → ${tb}.`, line: lineOf(B.text, where.split(".").pop()!) });
  if (Array.isArray(sa.enum) && Array.isArray(sb.enum)) {
    const ea = sa.enum as unknown[];
    const eb = sb.enum as unknown[];
    const removed = ea.filter((x) => !eb.includes(x));
    const added = eb.filter((x) => !ea.includes(x));
    if (dir === "request" && removed.length) out.push({ severity: "warning", message: `${where}: bỏ giá trị enum ${removed.map(String).join(", ")} (client đang gửi sẽ lỗi).` });
    if (dir === "response" && added.length) out.push({ severity: "warning", message: `${where}: thêm giá trị enum ${added.map(String).join(", ")} (client cũ có thể không xử lý).` });
  }
  const pa = isObj(sa.properties) ? sa.properties : {};
  const pb = isObj(sb.properties) ? sb.properties : {};
  const ra = new Set(Array.isArray(sa.required) ? (sa.required as string[]) : []);
  const rb = new Set(Array.isArray(sb.required) ? (sb.required as string[]) : []);
  for (const k of Object.keys(pa)) {
    if (!(k in pb)) {
      if (dir === "response") out.push({ severity: "warning", message: `${where}: bỏ trường "${k}" khỏi phản hồi.` });
    } else compareSchema(pa[k], pb[k], A, B, `${where}.${k}`, dir, out, depth + 1);
  }
  if (dir === "request") {
    for (const k of rb) if (!ra.has(k)) out.push({ severity: "warning", message: `${where}: trường "${k}" thành bắt buộc.`, line: lineOf(B.text, `${k}:`) });
  } else {
    for (const k of ra) if (!rb.has(k) && k in pb) out.push({ severity: "warning", message: `${where}: trường "${k}" không còn chắc chắn có trong phản hồi.` });
  }
  if (sa.items || sb.items) compareSchema(sa.items, sb.items, A, B, `${where}[]`, dir, out, depth + 1);
}

function jsonSchemaOf(content: unknown): unknown {
  if (!isObj(content)) return undefined;
  const media = content["application/json"] ?? Object.values(content)[0];
  return isObj(media) ? media.schema : undefined;
}

function openApiBreaking(A: SchemaCtx, B: SchemaCtx): SpecIssue[] {
  const out: SpecIssue[] = [];
  const pa = isObj(A.root.paths) ? A.root.paths : {};
  const pb = isObj(B.root.paths) ? B.root.paths : {};
  for (const [p, ia] of Object.entries(pa)) {
    const ib = pb[p];
    if (!isObj(ia)) continue;
    if (!isObj(ib)) {
      out.push({ severity: "warning", message: `Bỏ path ${p}.` });
      continue;
    }
    for (const m of METHODS) {
      const oa = ia[m];
      const ob = ib[m];
      if (!isObj(oa)) continue;
      const where = `${m.toUpperCase()} ${p}`;
      if (!isObj(ob)) {
        out.push({ severity: "warning", message: `Bỏ ${where}.`, line: lineOf(B.text, p) });
        continue;
      }
      const params = (o: Obj, item: Obj, ctx: SchemaCtx) =>
        [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(o.parameters) ? o.parameters : [])].map((x) => deref(ctx.root, x)).filter(isObj);
      const before = params(oa, ia, A);
      for (const q of params(ob, ib, B)) {
        const old = before.find((x) => x.name === q.name && x.in === q.in);
        if (q.required === true && (!old || old.required !== true)) out.push({ severity: "warning", message: `${where}: tham số ${String(q.in)} "${String(q.name)}" ${old ? "thành bắt buộc" : "mới và bắt buộc"}.`, line: lineOf(B.text, `name: ${String(q.name)}`) });
        if (old) compareSchema(old.schema, q.schema, A, B, `${where} ${String(q.in)}.${String(q.name)}`, "request", out);
      }
      for (const old of before) {
        if (!params(ob, ib, B).some((x) => x.name === old.name && x.in === old.in) && old.in !== "header") out.push({ severity: "warning", message: `${where}: bỏ tham số ${String(old.in)} "${String(old.name)}".` });
      }
      const rqa = deref(A.root, oa.requestBody);
      const rqb = deref(B.root, ob.requestBody);
      if (isObj(rqb) && rqb.required === true && !(isObj(rqa) && rqa.required === true)) out.push({ severity: "warning", message: `${where}: request body thành bắt buộc.` });
      if (isObj(rqa) && isObj(rqb)) compareSchema(jsonSchemaOf(rqa.content), jsonSchemaOf(rqb.content), A, B, `${where} body`, "request", out);
      const resA = isObj(oa.responses) ? oa.responses : {};
      const resB = isObj(ob.responses) ? ob.responses : {};
      for (const [code, ra] of Object.entries(resA)) {
        const rb = resB[code];
        if (rb === undefined) {
          if (/^2/.test(code)) out.push({ severity: "warning", message: `${where}: bỏ phản hồi ${code}.` });
          continue;
        }
        const da = deref(A.root, ra);
        const db = deref(B.root, rb);
        if (isObj(da) && isObj(db)) compareSchema(jsonSchemaOf(da.content), jsonSchemaOf(db.content), A, B, `${where} ${code}`, "response", out);
      }
    }
  }
  return out;
}

function asyncApiBreaking(A: SchemaCtx, B: SchemaCtx): SpecIssue[] {
  const out: SpecIssue[] = [];
  const ca = isObj(A.root.channels) ? A.root.channels : {};
  const cb = isObj(B.root.channels) ? B.root.channels : {};
  const payloads = (ch: Obj, ctx: SchemaCtx) => {
    const res: [string, unknown][] = [];
    for (const op of ["publish", "subscribe"]) {
      const o = deref(ctx.root, ch[op]);
      if (isObj(o)) {
        const msg = deref(ctx.root, o.message);
        if (isObj(msg)) res.push([op, msg.payload]);
      }
    }
    const msgs = deref(ctx.root, ch.messages); // AsyncAPI 3
    if (isObj(msgs)) for (const [k, m] of Object.entries(msgs)) {
      const mm = deref(ctx.root, m);
      if (isObj(mm)) res.push([k, mm.payload]);
    }
    return res;
  };
  for (const [name, a] of Object.entries(ca)) {
    const b = cb[name];
    if (!isObj(a)) continue;
    if (!isObj(b)) {
      out.push({ severity: "warning", message: `Bỏ channel ${name}.` });
      continue;
    }
    const pb = new Map(payloads(b, B));
    for (const [op, pa] of payloads(a, A)) {
      if (!pb.has(op)) {
        out.push({ severity: "warning", message: `${name}: bỏ ${op}.` });
        continue;
      }
      // A message is written by producers and read by consumers: check both directions.
      compareSchema(pa, pb.get(op), A, B, `${name} ${op}`, "response", out);
      compareSchema(pa, pb.get(op), A, B, `${name} ${op}`, "request", out);
    }
  }
  return out;
}

// ---------------------------------------------------------------- protobuf

interface ProtoField {
  message: string;
  name: string;
  type: string;
  number: number;
  line: number;
}

function parseProto(text: string): { fields: ProtoField[]; messages: Set<string>; rpcs: Map<string, number>; reserved: Map<string, Set<number>>; errors: SpecIssue[] } {
  const fields: ProtoField[] = [];
  const messages = new Set<string>();
  const rpcs = new Map<string, number>();
  const reserved = new Map<string, Set<number>>();
  const errors: SpecIssue[] = [];
  const stack: string[] = [];
  let service: string | undefined;
  text.split("\n").forEach((raw, i) => {
    const l = raw.replace(/\/\/.*$/, "");
    const msg = /^\s*(message|enum)\s+(\w+)\s*\{/.exec(l);
    if (msg) {
      stack.push(msg[2]!);
      messages.add(stack.join("."));
    }
    const svc = /^\s*service\s+(\w+)\s*\{/.exec(l);
    if (svc) service = svc[1];
    if (service) for (const rpc of l.matchAll(/\brpc\s+(\w+)\s*\(/g)) rpcs.set(`${service}.${rpc[1]}`, i + 1);
    const f = /^\s*(?:repeated\s+|optional\s+|required\s+)?([\w.<>, ]+?)\s+(\w+)\s*=\s*(\d+)\s*[;[]/.exec(l);
    if (f && stack.length && !/^\s*(option|reserved)\b/.test(l)) fields.push({ message: stack.join("."), type: f[1]!.replace(/\s+/g, ""), name: f[2]!, number: Number(f[3]), line: i + 1 });
    const res = /^\s*reserved\s+([\d\s,to]+);/.exec(l);
    if (res && stack.length) {
      const set = reserved.get(stack.join(".")) ?? new Set<number>();
      for (const part of res[1]!.split(",")) {
        const [a, b] = part.split("to").map((x) => Number(x.trim()));
        for (let n = a!; n <= (b ?? a!); n++) set.add(n);
      }
      reserved.set(stack.join("."), set);
    }
    for (const ch of l) {
      if (ch === "}") {
        if (stack.length) stack.pop();
        else service = undefined;
      }
    }
  });
  const seen = new Map<string, ProtoField>();
  for (const f of fields) {
    const key = `${f.message}#${f.number}`;
    const prev = seen.get(key);
    if (prev) errors.push({ severity: "error", message: `${f.message}: số field ${f.number} dùng cho cả "${prev.name}" và "${f.name}".`, line: f.line });
    seen.set(key, f);
  }
  return { fields, messages, rpcs, reserved, errors };
}

function checkProto(text: string): SpecIssue[] {
  const issues = parseProto(text).errors;
  if (!/^\s*syntax\s*=\s*"proto[23]"\s*;/m.test(text)) issues.push({ severity: "warning", message: 'Nên khai báo syntax = "proto3";', line: 1 });
  return issues;
}

function protoBreaking(before: string, after: string): SpecIssue[] {
  const a = parseProto(before);
  const b = parseProto(after);
  const out: SpecIssue[] = [];
  for (const m of a.messages) if (!b.messages.has(m)) out.push({ severity: "warning", message: `Bỏ message/enum ${m}.` });
  for (const r of a.rpcs.keys()) if (!b.rpcs.has(r)) out.push({ severity: "warning", message: `Bỏ rpc ${r}.` });
  for (const f of a.fields) {
    if (!b.messages.has(f.message)) continue;
    const same = b.fields.find((x) => x.message === f.message && x.number === f.number);
    const byName = b.fields.find((x) => x.message === f.message && x.name === f.name);
    if (!same) {
      if (!b.reserved.get(f.message)?.has(f.number)) out.push({ severity: "warning", message: `${f.message}: bỏ field "${f.name}" = ${f.number} mà không reserved số này.`, line: byName?.line });
      if (byName) out.push({ severity: "warning", message: `${f.message}: field "${f.name}" đổi số ${f.number} → ${byName.number}.`, line: byName.line });
    } else if (same.type !== f.type) out.push({ severity: "warning", message: `${f.message}: field ${f.number} đổi kiểu ${f.type} → ${same.type}.`, line: same.line });
  }
  return out;
}

/** Changes between two versions of a spec that would break existing callers or consumers. */
export function breakingChanges(rel: string, before: string, after: string): SpecIssue[] {
  const kind = specKind(rel, after) ?? specKind(rel, before);
  if (!kind || !before.trim()) return [];
  if (kind === "proto") return protoBreaking(before, after);
  const a = parseDoc(before).doc;
  const b = parseDoc(after).doc;
  if (!a || !b) return [];
  const A = { root: a, text: before };
  const B = { root: b, text: after };
  return kind === "openapi" ? openApiBreaking(A, B) : asyncApiBreaking(A, B);
}
