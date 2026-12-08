import { t } from './i18n.js?v=20261211';
// End-to-end search: OpenAlex works -> PI-like authors (last/corresponding, US) -> signals.
import { oa, shortId, resolveUser } from './openalex.js?v=20261211';
import { buildQuery, groupExpr, termExpr, queryLabel } from './query.js?v=20261211';
import { computeSignals } from './scoring.js?v=20261211';
import { nameParts } from './reporter.js?v=20261211';

const WORK_FIELDS = 'id,title,publication_year,authorships,relevance_score,awards,doi,ids,topics,corresponding_author_ids';
const MAX_CANDIDATES = 30;
const SHORTLIST = MAX_CANDIDATES + 15;
const POOL_LOOKUP = 100; // authors whose matching papers are all fetched; OpenAlex's OR-ed ID limit

function isUS(authorship) {
  return (authorship.institutions || []).some(i => i.country_code === 'US');
}

function normalizeWork(w, role) {
  return {
    id: shortId(w.id),
    title: w.title || '',
    year: w.publication_year,
    doi: w.doi || '',
    pmid: w.ids?.pmid || '',
    relevance: w.relevance_score || 0,
    role,
    awards: (w.awards || []).map(a => ({
      id: shortId(a.id), name: a.display_name || '', funder: a.funder_display_name || '', awardId: a.funder_award_id || '',
    })),
  };
}

function aggregateAuthors(works) {
  const byAuthor = new Map();
  for (const w of works) {
    const corresponding = new Set((w.corresponding_author_ids || []).map(shortId));
    for (const a of w.authorships || []) {
      const id = shortId(a.author?.id);
      if (!id) continue;
      const isLast = a.author_position === 'last';
      const isCorr = corresponding.has(id);
      if (!(isLast || isCorr) || !isUS(a)) continue;
      const entry = byAuthor.get(id) || { id, name: a.author.display_name, paperInstitution: '', usInstitutions: new Set(), works: [] };
      for (const i of a.institutions) if (i.country_code === 'US') entry.usInstitutions.add(i.display_name);
      entry.paperInstitution ||= (a.institutions.find(i => i.country_code === 'US') || {}).display_name || '';
      entry.works.push(normalizeWork(w, isLast ? 'last' : 'corr'));
      byAuthor.set(id, entry);
    }
  }
  return [...byAuthor.values()];
}

async function collaboratorPaths(user, cands, year, opts) {
  const userId = shortId(user.id);
  const candIds = cands.map(c => c.id);
  const from = `${year - 10}-01-01`;
  const sel = 'id,title,publication_year,authorships,doi';

  const userWorks = await oa('/works', {
    filter: `author.id:${userId},from_publication_date:${from}`, per_page: 200, select: sel, sort: 'publication_year:desc',
  }, opts);
  const coauthors = new Map(); // id -> {name, count, work}
  for (const w of userWorks.results) for (const a of w.authorships) {
    const id = shortId(a.author?.id);
    if (!id || id === userId) continue;
    const e = coauthors.get(id) || { name: a.author.display_name, count: 0, work: w };
    e.count++; coauthors.set(id, e);
  }
  const topCoauthors = [...coauthors.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 100).map(e => e[0]);

  const directQ = oa('/works', {
    filter: `authorships.author.id:${userId},authorships.author.id:${candIds.join('|')}`, per_page: 200, select: sel,
  }, opts);
  const sharedQ = topCoauthors.length ? oa('/works', {
    filter: `authorships.author.id:${candIds.join('|')},authorships.author.id:${topCoauthors.join('|')},from_publication_date:${from}`,
    per_page: 200, select: sel, sort: 'publication_year:desc',
  }, opts) : Promise.resolve({ results: [] });
  const [direct, shared] = await Promise.all([directQ, sharedQ]);

  const result = new Map(candIds.map(id => [id, { status: 'ok', direct: [], shared: [] }]));
  const ref = w => ({ id: shortId(w.id), title: w.title, year: w.publication_year, doi: w.doi || '' });
  for (const w of direct.results) for (const a of w.authorships) {
    const r = result.get(shortId(a.author?.id));
    if (r && !r.direct.some(d => d.id === shortId(w.id))) r.direct.push(ref(w));
  }
  const coauthorSet = new Set(topCoauthors);
  for (const w of shared.results) {
    const ids = w.authorships.map(a => shortId(a.author?.id));
    if (ids.includes(userId)) continue;
    const linkers = w.authorships.filter(a => coauthorSet.has(shortId(a.author?.id)));
    for (const cid of ids) {
      const r = result.get(cid);
      if (!r) continue;
      for (const l of linkers) {
        const lid = shortId(l.author.id);
        if (lid === cid || r.shared.some(s => s.id === lid)) continue;
        r.shared.push({ id: lid, name: l.author.display_name, candWork: ref(w), userWork: ref(coauthors.get(lid).work) });
      }
    }
  }
  return result;
}

export const SEARCH_BASE = year => `from_publication_date:${year - 5}-01-01,authorships.institutions.country_code:US,type:article`;

export async function countWorks(expr, year, opts) {
  const d = await oa('/works', { filter: `title_and_abstract.search:${expr},${SEARCH_BASE(year)}`, per_page: 1, select: 'id' }, opts);
  return d.meta.count;
}

// When a search finds nothing, find which concept group / term matched nothing (often a typo).
async function explainEmpty(groups, year, opts) {
  for (const [i, g] of groups.entries()) {
    if (!g.length || await countWorks(groupExpr(g), year, opts)) continue;
    const zero = [];
    for (const t of g) if (!(await countWorks(termExpr(t), year, opts))) zero.push(t);
    return t('e.concept', i + 1, zero);
  }
  return t('e.combo');
}

// Share of each candidate's works (last 5 years) that match the query.
// Totals come from the author records' counts_by_year (no extra request); matches come from
// one group_by request. A candidate pushed out of group_by's 200-group cap falls back to the
// matching works already in the pool, which is a lower bound.
async function focusCounts(cands, q, year, opts) {
  const d = await oa('/works', {
    filter: `authorships.author.id:${cands.map(c => c.id).join('|')},from_publication_date:${year - 5}-01-01,title_and_abstract.search:${q}`,
    group_by: 'authorships.author.id',
  }, opts);
  const matched = new Map(d.group_by.map(g => [shortId(g.key), g.count]));
  return new Map(cands.filter(c => c.recentTotal > 0).map(c => {
    const m = Math.min(c.recentTotal, Math.max(matched.get(c.id) || 0, c.works.length));
    return [c.id, { total: c.recentTotal, matched: m }];
  }));
}

export async function search({ groups, exclude = [], userInput = '', apiKey = '', onProgress = () => {} }) {
  const q = buildQuery(groups, exclude);
  const opts = { apiKey };
  const year = new Date().getFullYear();

  onProgress(t('p.works'));
  const userP = resolveUser(userInput, opts);
  const params = {
    filter: `title_and_abstract.search:${q},${SEARCH_BASE(year)}`,
    per_page: 200, select: WORK_FIELDS,
  };
  // Heavy search pages run one after another: parallel Boolean searches trip OpenAlex's burst limit.
  const [p1, user] = await Promise.all([oa('/works', { ...params, page: 1 }, opts), userP]);
  const p2 = p1.meta.count > 200 ? await oa('/works', { ...params, page: 2 }, opts).catch(() => ({ results: [] })) : { results: [] };
  let works = [...p1.results, ...p2.results];
  if (!works.length) throw new Error(t('e.none') + await explainEmpty(groups, year, opts));

  // The pages above hold only the most relevant 400 matches. Count matching papers per author
  // over all matches, then fetch the matching papers of the 100 most prolific authors, so a
  // person is not missed just because their papers fell outside the first 400.
  if (p1.meta.count > works.length) {
    onProgress(t('p.allAuthors', p1.meta.count));
    try {
      const g = await oa('/works', { filter: params.filter, group_by: 'authorships.author.id', per_page: POOL_LOOKUP }, opts);
      const ids = g.group_by.map(x => shortId(x.key)).filter(Boolean).slice(0, POOL_LOOKUP);
      const extraParams = { filter: `authorships.author.id:${ids.join('|')},${params.filter}`, per_page: 200, select: WORK_FIELDS };
      const e1 = await oa('/works', { ...extraParams, page: 1 }, opts);
      const e2 = e1.meta.count > 200 ? await oa('/works', { ...extraParams, page: 2 }, opts).catch(() => ({ results: [] })) : { results: [] };
      const seen = new Set(works.map(w => w.id));
      works = works.concat([...e1.results, ...e2.results].filter(w => !seen.has(w.id) && seen.add(w.id)));
    } catch { /* fall back to the 400 most relevant */ }
  }

  onProgress(t('p.authors', works.length));
  // Rank by number of matching papers as last/corresponding author, then summed relevance.
  const pool = aggregateAuthors(works)
    .map(c => ({ ...c, relSum: c.works.reduce((s, w) => s + w.relevance, 0) }))
    .sort((a, b) => b.works.length - a.works.length || b.relSum - a.relSum);
  let cands = pool.slice(0, SHORTLIST);
  const nonUS = new Map();

  const authors = await oa('/authors', {
    filter: `openalex_id:${cands.map(c => c.id).join('|')}`, per_page: 50,
    select: 'id,display_name,orcid,last_known_institutions,topics,works_count,summary_stats,counts_by_year',
  }, opts);
  const info = new Map(authors.results.map(a => [shortId(a.id), a]));
  cands = cands.flatMap(c => {
    const a = info.get(c.id);
    const lki = a?.last_known_institutions || [];
    const usList = lki.filter(i => i.country_code === 'US');
    // Prefer universities / hospitals over umbrella units such as HHMI or consortia.
    const usInst = usList.find(i => i.type === 'education') || usList.find(i => i.type === 'healthcare') || usList[0];
    if (lki.length && !usInst) { nonUS.set(c.id, lki[0].display_name); return []; } // latest affiliation outside the US
    return [{
      ...c,
      name: a?.display_name || c.name,
      orcid: a?.orcid || '',
      institution: usInst?.display_name || c.paperInstitution,
      institutionSource: usInst ? 'recent' : 'byline',
      // All US institutions seen for this person, used to check NIH awardee organizations.
      institutions: [...new Set([...usList.map(i => i.display_name), ...c.usInstitutions])],
      nameParts: nameParts(a?.display_name || c.name),
      nih: { status: 'pending' },
      worksCount: a?.works_count || 0,
      recentTotal: (a?.counts_by_year || []).filter(y => y.year >= year - 5).reduce((s, y) => s + y.works_count, 0),
      hIndex: a?.summary_stats?.h_index ?? null,
      topics: new Map((a?.topics || []).map(t => [shortId(t.id), t.count || 1])),
      topicNames: (a?.topics || []).slice(0, 5).map(t => t.display_name),
      works: c.works.sort((x, y) => y.year - x.year),
    }];
  }).filter(c => !user || c.id !== shortId(user.id)).slice(0, MAX_CANDIDATES);

  onProgress(t('p.focus'));
  let focusError = '';
  try {
    const focus = await focusCounts(cands, q, year, opts);
    for (const c of cands) c.focus = focus.get(c.id) || null;
  } catch (e) {
    focusError = e.message;
    for (const c of cands) c.focus = null;
  }

  if (user) {
    onProgress(t('p.collab', user.display_name));
    try {
      const paths = await collaboratorPaths(user, cands, year, opts);
      for (const c of cands) c.collab = paths.get(c.id);
    } catch {
      for (const c of cands) c.collab = { status: 'failed' };
    }
  } else {
    for (const c of cands) c.collab = { status: 'disabled' };
  }

  const ctx = {
    year,
    maxRelevance: Math.max(...cands.map(c => c.relSum), 0),
  };
  for (const c of cands) c.signals = computeSignals(c, ctx);
  // Kept for the "why isn't this person listed?" diagnosis.
  const trace = {
    poolRank: new Map(pool.map((c, i) => [c.id, i + 1])), poolSize: pool.length, nonUS,
    shortlist: SHORTLIST,
    retrieved: new Set(works.map(w => shortId(w.id))),
  };
  return { cands, user, ctx, worksCount: works.length, totalHits: p1.meta?.count || works.length, query: q,
    label: queryLabel(groups), groups, exclude, focusError, trace };
}
