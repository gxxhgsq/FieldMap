import { t, lang } from './i18n.js?v=20261211';
// Claude features via the FieldMap Worker. The model only proposes search concepts and
// wording; retrieval, scoring and verification stay deterministic. Every model output is
// validated here before it reaches the page.
import { proxyUrl } from './reporter.js?v=20261211';
import { parseTerms } from './query.js?v=20261211';


async function callAIData(path, payload) {
  const base = proxyUrl().replace(/\/+$/, '');
  if (!base) throw new Error(t('ai.err.noProxy'));
  let response;
  try {
    response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ ...payload, lang }) });
  } catch {
    throw new Error(t('ai.err.down'));
  }
  const data = await response.json().catch(() => ({}));
  if (response.status === 503) throw new Error(t('ai.err.noKey'));
  if (!response.ok) throw new Error(t('ai.err.down'));
  return data;
}

async function callAI(path, payload) {
  return (await callAIData(path, payload)).text || '';
}

// Pure: pull the first JSON object out of a model reply (tolerates code fences or stray prose).
export function parseJsonLoose(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(t('ai.err.format'));
  try { return JSON.parse(text.slice(start, end + 1)); } catch { throw new Error(t('ai.err.format')); }
}

// Pure: keep at most 3 concepts x 8 terms, cleaned with the same parser as manual input.
export function normalizeConcepts(data) {
  const clean = list => parseTerms((Array.isArray(list) ? list : []).filter(t => typeof t === 'string').join(', ')).slice(0, 8);
  const concepts = (Array.isArray(data.concepts) ? data.concepts : []).slice(0, 3).map(clean).filter(g => g.length);
  if (!concepts.length) throw new Error(t('ai.err.empty'));
  while (concepts.length < 3) concepts.push([]);
  const orcid = typeof data.orcid === 'string' && /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/i.test(data.orcid.trim()) ? data.orcid.trim() : '';
  return { concepts, exclude: clean(data.exclude).slice(0, 6), note: typeof data.note === 'string' ? data.note.slice(0, 200) : '', orcid };
}

export async function conceptsFromDescription(text) {
  return normalizeConcepts(parseJsonLoose(await callAI('/ai/concepts', { mode: 'describe', text })));
}

export async function expandConcepts(concepts, exclude) {
  return normalizeConcepts(parseJsonLoose(await callAI('/ai/concepts', { mode: 'expand', concepts, exclude })));
}

export async function conceptsFromCV(file) {
  if (file.size > 2_800_000) throw new Error(t('ai.err.size'));
  let payload;
  if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    payload = { mode: 'cv', pdfBase64: btoa(binary) };
  } else if (/\.txt$/i.test(file.name) || file.type.startsWith('text/')) {
    payload = { mode: 'cv', text: (await file.text()).slice(0, 60000) };
  } else {
    throw new Error(t('ai.err.type'));
  }
  return normalizeConcepts(parseJsonLoose(await callAI('/ai/concepts', payload)));
}

// Pure: the evidence package sent for an explanation. Only retrieved, sourced items.
export function evidenceFor(c, query) {
  return {
    search_query: query,
    researcher: { name: c.name, institution: c.institution },
    research_focus: c.focus ? `${c.focus.matched} of ${c.focus.total} works in the last 5 years match the search` : 'unknown',
    papers: c.works.slice(0, 8).map(w => ({ id: w.id, title: w.title, year: w.year, role: w.role === 'last' ? 'last author' : 'corresponding author' })),
    nih_projects: (c.nih?.status === 'ok' ? c.nih.projects : []).slice(0, 5).map(p => ({ id: p.number, title: p.title, role: p.role, years: `${p.start.slice(0, 4)}-${p.end.slice(0, 4)}` })),
    collaboration: c.collab?.status === 'ok' && (c.collab.direct.length || c.collab.shared.length)
      ? { id: 'collab', direct_coauthored_papers: c.collab.direct.length, shared_coauthors: c.collab.shared.slice(0, 5).map(s => s.name) } : null,
  };
}

// Pure: keep only sentences whose every source id exists in the evidence package.
export function filterExplanation(data, evidence) {
  const ids = new Set([...evidence.papers.map(p => p.id), ...evidence.nih_projects.map(p => p.id),
    ...(evidence.collaboration ? ['collab'] : [])]);
  const sentences = (Array.isArray(data.sentences) ? data.sentences : [])
    .filter(s => s && typeof s.text === 'string' && s.text.trim() && Array.isArray(s.sources) && s.sources.length
      && s.sources.every(id => ids.has(String(id))))
    .slice(0, 4)
    .map(s => ({ text: s.text.trim().slice(0, 600), sources: s.sources.map(String) }));
  const dropped = (Array.isArray(data.sentences) ? data.sentences.length : 0) - sentences.length;
  return { sentences, dropped: Math.max(0, dropped) };
}

// Pure: keep only well-formed postings from the Worker's hiring check.
export function normalizeHiring(data) {
  const s = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  const findings = (Array.isArray(data?.findings) ? data.findings : [])
    .filter(f => f && /^https?:\/\//.test(f.url) && ['verified', 'unverified'].includes(f.status))
    .slice(0, 6)
    .map(f => ({ url: s(f.url, 500), quote: s(f.quote, 300), position: s(f.position, 80), date: s(f.date, 40), source: s(f.source, 20), status: f.status }));
  // Notes are plain text: drop Markdown links and bare URLs that the model sometimes adds.
  const plain = v => s(v, 2000).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\(?https?:\/\/\S+\)?/g, '').replace(/\s+([,.;])/g, '$1').replace(/\s{2,}/g, ' ').trim().slice(0, 400);
  // A note cut off by a length limit ends mid-word: keep whole sentences only, else mark the cut.
  const whole = v => {
    const p = plain(v).replace(/\s*\[[^\]]*$/, '');
    if (!p || /[.!?。！？)]$/.test(p)) return p;
    const end = Math.max(...['. ', '。', '! ', '? '].map(m => p.lastIndexOf(m)));
    return end > 40 ? p.slice(0, end + 1).trim() : p.replace(/\s+\S*$/, '') + '…';
  };
  return { findings, dropped: Number(data?.dropped) || 0, note: whole(data?.note), noteLinkedIn: whole(data?.noteLinkedIn) };
}

export async function checkHiring(person) {
  return normalizeHiring(await callAIData('/ai/hiring', { name: person.name, institution: person.institution || '' }));
}

export async function explain(c, query) {
  const evidence = evidenceFor(c, query);
  return filterExplanation(parseJsonLoose(await callAI('/ai/explain', { evidence })), evidence);
}
