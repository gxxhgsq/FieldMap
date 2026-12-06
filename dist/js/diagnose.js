// "Why isn't this person listed?" Re-checks one researcher against the last search and
// reports the first pipeline step that excluded them. Costs 2–6 OpenAlex requests.
import { oa, shortId } from './openalex.js?v=20261210';
import { groupExpr, buildQuery } from './query.js?v=20261210';
import { SEARCH_BASE } from './search.js?v=20261210';

const AUTHOR_FIELDS = 'id,display_name,works_count,last_known_institutions,counts_by_year';

// Name, ORCID or OpenAlex ID -> up to 5 OpenAlex author profiles.
export async function findProfiles(input, opts) {
  const raw = input.trim();
  const orcid = raw.match(/(\d{4}-\d{4}-\d{4}-\d{3}[\dX])/i);
  const oaid = raw.match(/\b(A\d{5,})\b/i);
  if (orcid || oaid) {
    const path = orcid ? '/authors/orcid:' + orcid[1].toUpperCase() : '/authors/' + oaid[1].toUpperCase();
    try { return [await oa(path, { select: AUTHOR_FIELDS }, opts)]; } catch (e) { if (/404/.test(e.message)) return []; throw e; }
  }
  const d = await oa('/authors', { search: raw, per_page: 5, select: AUTHOR_FIELDS }, opts);
  return d.results.filter(a => a.works_count > 0);
}

async function authorCount(id, expr, year, opts) {
  const d = await oa('/works', { filter: `authorships.author.id:${id},title_and_abstract.search:${expr},${SEARCH_BASE(year)}`, per_page: 1, select: 'id' }, opts);
  return d.meta.count;
}

// Returns { kind, ... }; the page turns it into text. Kinds, in pipeline order:
// listed, nonUS, zero, notPI, notRetrieved, belowCut, droppedLater.
export async function diagnose(author, result, opts) {
  const id = shortId(author.id);
  const year = result.ctx.year;
  const lki = author.last_known_institutions || [];
  const base = {
    id, name: author.display_name, from: year - 5,
    recentTotal: (author.counts_by_year || []).filter(y => y.year >= year - 5).reduce((s, y) => s + y.works_count, 0),
  };
  if (result.cands.some(c => c.id === id)) return { ...base, kind: 'listed' };
  if (lki.length && !lki.some(i => i.country_code === 'US')) return { ...base, kind: 'nonUS', inst: lki[0].display_name };

  const d = await oa('/works', {
    filter: `authorships.author.id:${id},title_and_abstract.search:${result.query},${SEARCH_BASE(year)}`,
    per_page: 50, select: 'id,title,publication_year,authorships,corresponding_author_ids', sort: 'relevance_score:desc',
  }, opts);

  if (!d.meta.count) {
    const perConcept = [];
    for (const [i, g] of result.groups.entries()) {
      if (g.length) perConcept.push({ i: i + 1, terms: g, n: await authorCount(id, groupExpr(g), year, opts) });
    }
    const excluded = result.exclude.length ? await authorCount(id, buildQuery(result.groups), year, opts) : 0;
    return { ...base, kind: 'zero', perConcept, excluded };
  }

  const works = d.results.map(w => {
    const a = w.authorships.find(x => shortId(x.author?.id) === id) || {};
    return {
      id: shortId(w.id), title: w.title || '', year: w.publication_year, position: a.author_position || 'middle',
      corr: (w.corresponding_author_ids || []).map(shortId).includes(id),
      us: (a.institutions || []).some(i => i.country_code === 'US'),
    };
  });
  const matched = { ...base, matched: d.meta.count, works };
  if (!works.some(w => (w.position === 'last' || w.corr) && w.us)) return { ...matched, kind: 'notPI' };
  if (result.trace.nonUS.has(id)) return { ...matched, kind: 'nonUS', inst: result.trace.nonUS.get(id) };
  const rank = result.trace.poolRank.get(id);
  if (!rank) return { ...matched, kind: 'notRetrieved' };
  if (rank > result.trace.shortlist) return { ...matched, kind: 'belowCut', rank, pool: result.trace.poolSize };
  return { ...matched, kind: 'droppedLater', rank };
}
