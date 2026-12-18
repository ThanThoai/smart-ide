/** Remove Vietnamese (and other Latin) diacritics, including đ/Đ which NFD does not decompose. */
export function foldDiacritics(s: string): string {
  return s.normalize("NFD").replace(/\p{Mn}+/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

/**
 * FTS5's `remove_diacritics 2` handles combining marks but not đ, which is a
 * distinct letter. Text sent to the FTS index and queries both go through this.
 */
export function ftsFold(s: string): string {
  return s.replace(/đ/g, "d").replace(/Đ/g, "D");
}

/** Heading → anchor slug, e.g. "Luồng đăng nhập" → "luong-dang-nhap". */
export function slugify(s: string): string {
  return foldDiacritics(s)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

/** Rough token estimate (≈4 chars per token); used for chunk sizing and budgets. */
export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 4);
}
