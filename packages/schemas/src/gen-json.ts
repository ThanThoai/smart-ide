// Writes JSON Schema files (used by the extension for in-editor validation, §4.5).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { schemas, z } from "./index.js";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "json");
mkdirSync(out, { recursive: true });
for (const [name, schema] of Object.entries(schemas)) {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  writeFileSync(join(out, `${name}.schema.json`), JSON.stringify(json, null, 2) + "\n");
}
console.log(`wrote ${Object.keys(schemas).length} schemas to ${out}`);
