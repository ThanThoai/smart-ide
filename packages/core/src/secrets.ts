/** §12: redact secret-looking strings before indexing. Patterns are deliberately conservative. */
const PATTERNS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g],
  ["Anthropic/OpenAI key", /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  [
    "secret assignment",
    /\b((?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?)([A-Za-z0-9/+_=.-]{16,})/gi,
  ],
];

export interface RedactResult {
  text: string;
  found: string[];
}

export function redactSecrets(text: string): RedactResult {
  const found: string[] = [];
  let out = text;
  for (const [name, re] of PATTERNS) {
    out = out.replace(re, (m: string, prefix?: string) => {
      found.push(name);
      return name === "secret assignment" && typeof prefix === "string" ? `${prefix}[REDACTED]` : "[REDACTED]";
    });
  }
  return { text: out, found: [...new Set(found)] };
}
