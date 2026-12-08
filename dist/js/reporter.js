// NIH RePORTER lookup through the CORS relay, with local identity checks.
// A project counts only if a listed PI matches the candidate's name AND the awardee
// organization matches one of the candidate's US institutions seen in OpenAlex.
import { REPORTER_PROXY } from './config.js?v=20261211';

const BATCH = 10;
const PAGE = 500;
const MAX_ROWS = 1500;

export function proxyUrl() {
  try { return localStorage.getItem('fm-reporter-proxy') || REPORTER_PROXY; } catch { return REPORTER_PROXY; }
}

export function tokens(text) {
  const special = { 'ı': 'i', 'ł': 'l', 'ø': 'o', 'ß': 'ss', 'æ': 'ae', 'đ': 'd' };
  return String(text || '').toLowerCase().replace(/[ıłøßæđ]/g, ch => special[ch]).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}

export function nameParts(displayName) {
  const t = tokens(displayName.replace(/\(.*?\)/g, ''));
  return { first: t[0] || '', last: t[t.length - 1] || '' };
}

export function nameMatches(cand, pi) {
  const last = tokens(pi.last_name);
  const first = tokens(pi.first_name)[0] || '';
  if (!last.length || last[last.length - 1] !== cand.last || !first || !cand.first) return false;
  if (first === cand.first) return true;
  // Accept an initial on either side ("J" vs "Jean"), never a mere prefix ("Yan" vs "Yanliang").
  return (first.length === 1 || cand.first.length === 1) && first[0] === cand.first[0];
}

const ABBREV = { univ: 'university', coll: 'college', med: 'medical', hlth: 'health', sci: 'science',
  scis: 'science', sciences: 'science', ctr: 'center', centre: 'center', inst: 'institute', hosp: 'hospital',
  natl: 'national', can: 'cancer', res: 'research', st: 'saint', tech: 'technology', mt: 'mount' };
const GENERIC = new Set(['university', 'college', 'medical', 'medicine', 'school', 'of', 'the', 'at', 'and',
  'for', 'in', 'center', 'institute', 'inc', 'hospital', 'science', 'system', 'campus', 'llc', 'foundation',
  'research', 'health', 'state']);

export function orgKey(name) {
  return new Set(tokens(name).map(t => ABBREV[t] || t).filter(t => !GENERIC.has(t)));
}

export function orgMatches(a, b) {
  const x = orgKey(a), y = orgKey(b);
  if (!x.size || !y.size) return false;
  const within = (s, t) => [...s].every(v => t.has(v));
  return within(x, y) || within(y, x);
}

// Pure: turn RePORTER rows into per-candidate verified / name-only project lists.
export function matchProjects(cands, rows, today) {
  const out = new Map(cands.map(c => [c.id, { status: 'ok', projects: [], nameOnly: [] }]));
  for (const row of rows) {
    const start = (row.project_start_date || '').slice(0, 10);
    const end = (row.project_end_date || '').slice(0, 10);
    if (!start || !end || start > today || end < today) continue; // active projects only
    const org = row.organization?.org_name || '';
    for (const c of cands) {
      const pi = (row.principal_investigators || []).find(p => nameMatches(c.nameParts, p));
      if (!pi) continue;
      const r = out.get(c.id);
      // Merge fiscal years and subprojects of one award under its core project number.
      const key = row.core_project_num || row.project_num;
      const project = {
        key, number: row.core_project_num || row.project_num, title: row.project_title || '',
        org, start, end, role: pi.is_contact_pi ? 'Contact PI' : 'PI',
        url: 'https://reporter.nih.gov/project-details/' + row.appl_id,
      };
      const list = c.institutions.some(i => orgMatches(i, org)) ? r.projects : r.nameOnly;
      const existing = list.find(p => p.key === key);
      if (!existing) list.push({ ...project, subprojects: row.subproject_id ? 1 : 0 });
      else if (row.subproject_id) existing.subprojects++;
    }
  }
  return out;
}

async function post(url, body) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error('RePORTER HTTP ' + response.status);
  return response.json();
}

export async function lookupFunding(cands, today = new Date().toISOString().slice(0, 10)) {
  const url = proxyUrl();
  if (!url) return new Map(cands.map(c => [c.id, { status: 'disabled' }]));
  const year = +today.slice(0, 4);
  const rows = [];
  try {
    for (let i = 0; i < cands.length; i += BATCH) {
      const pi_names = cands.slice(i, i + BATCH).map(c =>
        c.nameParts.first.length > 1 ? { first_name: c.nameParts.first, last_name: c.nameParts.last } : { last_name: c.nameParts.last });
      for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
        const data = await post(url, {
          criteria: { pi_names, fiscal_years: [year - 1, year, year + 1], exclude_subprojects: false },
          include_fields: ['ApplId', 'ProjectNum', 'CoreProjectNum', 'SubprojectId', 'ProjectTitle',
            'PrincipalInvestigators', 'Organization', 'ProjectStartDate', 'ProjectEndDate'],
          limit: PAGE, offset, sort_field: 'fiscal_year', sort_order: 'desc',
        });
        rows.push(...data.results);
        if (offset + PAGE >= data.meta.total) break;
      }
      await new Promise(r => setTimeout(r, 400)); // be gentle with the public API
    }
  } catch {
    return new Map(cands.map(c => [c.id, { status: 'failed' }]));
  }
  return matchProjects(cands, rows, today);
}
