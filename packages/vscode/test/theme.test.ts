/**
 * The Smart IDE colour themes: registered, internally consistent, and readable.
 * Contrast is computed (WCAG 2 relative luminance); how the themes look in the editor still needs a manual run.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkgDir = join(fileURLToPath(import.meta.url), "../..");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
type Theme = { name: string; type: string; colors: Record<string, string>; tokenColors: { name: string; settings: { foreground?: string } }[] };
const themes: Theme[] = pkg.contributes.themes.map((t: { path: string }) => JSON.parse(readFileSync(join(pkgDir, t.path), "utf8")));

const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe("Smart IDE colour themes", () => {
  it("registers a dark and a light theme whose files match their registration", () => {
    expect(pkg.contributes.themes.map((t: { label: string; uiTheme: string }) => [t.label, t.uiTheme])).toEqual([
      ["Smart IDE Dark", "vs-dark"],
      ["Smart IDE Light", "vs"],
    ]);
    expect(themes.map((t) => [t.name, t.type])).toEqual([
      ["Smart IDE Dark", "dark"],
      ["Smart IDE Light", "light"],
    ]);
    for (const t of themes) for (const [k, v] of Object.entries(t.colors)) expect(v, `${t.name} ${k}`).toMatch(/^#[0-9A-F]{6}([0-9A-F]{2})?$/);
  });

  it("uses the agreed tokens", () => {
    const pick = (t: Theme) => [t.colors["editor.background"], t.colors["sideBar.background"], t.colors["foreground"], t.colors["descriptionForeground"], t.colors["button.background"]];
    expect(pick(themes[0]!)).toEqual(["#16202B", "#1B2733", "#E8EEF3", "#A3B4C3", "#F2B544"]);
    expect(pick(themes[1]!)).toEqual(["#F1F4F7", "#FFFFFF", "#16202B", "#4D6074", "#F2B544"]);
  });

  it("session state colours are declared once and both themes set every one of them", () => {
    const ids = pkg.contributes.colors.map((c: { id: string }) => c.id).sort();
    expect(ids).toEqual(["smartIde.sessionFailed", "smartIde.sessionIdle", "smartIde.sessionReview", "smartIde.sessionRunning", "smartIde.sessionWaiting"]);
    for (const c of pkg.contributes.colors) {
      expect(themes[0]!.colors[c.id]).toBe(c.defaults.dark);
      expect(themes[1]!.colors[c.id]).toBe(c.defaults.light);
    }
  });

  it("text and state colours reach 4.5:1 on every surface they sit on", () => {
    const surfaces = ["editor.background", "sideBar.background", "panel.background", "list.activeSelectionBackground", "list.hoverBackground"];
    const text = ["foreground", "descriptionForeground", "textLink.foreground", "errorForeground", "list.warningForeground", "smartIde.sessionWaiting", "smartIde.sessionRunning", "smartIde.sessionIdle", "smartIde.sessionReview", "smartIde.sessionFailed"];
    const pairs: [string, string][] = [
      ["button.foreground", "button.background"],
      ["button.foreground", "button.hoverBackground"],
      ["button.secondaryForeground", "button.secondaryBackground"],
      ["statusBar.foreground", "statusBar.background"],
      ["statusBarItem.warningForeground", "statusBarItem.warningBackground"],
      ["activityBarBadge.foreground", "activityBarBadge.background"],
      ["tab.inactiveForeground", "tab.inactiveBackground"],
      ["editorLineNumber.foreground", "editor.background"],
      ["input.placeholderForeground", "input.background"],
      ["terminal.foreground", "terminal.background"],
      ...surfaces.flatMap((s) => text.map((t): [string, string] => [t, s])),
    ];
    const low: string[] = [];
    for (const t of themes) {
      for (const [fg, bg] of pairs) {
        const r = contrast(t.colors[fg]!, t.colors[bg]!);
        if (r < 4.5) low.push(`${t.name}: ${fg} on ${bg} = ${r.toFixed(2)}`);
      }
      for (const tok of t.tokenColors) {
        if (!tok.settings.foreground) continue;
        const r = contrast(tok.settings.foreground, t.colors["editor.background"]!);
        if (r < 4.5) low.push(`${t.name}: token "${tok.name}" = ${r.toFixed(2)}`);
      }
    }
    expect(low).toEqual([]);
  });
});
