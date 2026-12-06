import { t } from './i18n.js?v=20261210';
// Build an OpenAlex Boolean search from concept groups.
// Synonyms inside a group are OR-ed, groups are AND-ed, exclusions are NOT-ed.
// Multi-word terms become quoted phrases, so "immune development" no longer
// matches "diabetes development".

export function parseTerms(text) {
  return String(text || '')
    .split(/[,，;；\n]+/)
    .map(t => t.replace(/["“”()（）:|]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(t => t.length >= 2)
    .slice(0, 12);
}

export function termExpr(term) {
  return term.includes(' ') ? `"${term}"` : term;
}

export function groupExpr(terms) {
  const parts = terms.map(termExpr);
  return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
}

// groups: array of term arrays (empty ones ignored); exclude: term array
export function buildQuery(groups, exclude = []) {
  const used = groups.filter(g => g.length);
  if (!used.length) throw new Error(t('e.needC1'));
  let q = used.map(groupExpr).join(' AND ');
  if (exclude.length) q += ` NOT ${groupExpr(exclude)}`;
  return q;
}

export function queryLabel(groups) {
  return groups.filter(g => g.length).map(g => g[0]).join(' × ');
}
