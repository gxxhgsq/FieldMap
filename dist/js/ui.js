import { search } from './search.js?v=20261211';
import { SIGNALS, DEFAULT_WEIGHTS, weightShares, rank, recentWorks, distinctAwards, computeSignals } from './scoring.js?v=20261211';
import { lookupFunding } from './reporter.js?v=20261211';
import { parseTerms, buildQuery } from './query.js?v=20261211';
import { conceptsFromDescription, conceptsFromCV, expandConcepts, explain, checkHiring } from './ai.js?v=20261211';
import { findProfiles, diagnose } from './diagnose.js?v=20261211';
import { t, lang, setLang } from './i18n.js?v=20261211';

const $ = s => document.querySelector(s);
const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}
const link = (href, text) => el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
const sigLabel = key => t('sig.' + key);
const roleLabel = r => t(r === 'last' ? 'role.last' : 'role.corr');
const opts = () => ({ apiKey: $('#apiKey').value.trim() });

let state = { result: null, weights: { ...DEFAULT_WEIGHTS, ...store.get('fm-weights-v2', {}) }, detailFor: null, why: null };

// ---------- language ----------
function applyStatic() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.title = t('doc.title');
  for (const n of document.querySelectorAll('[data-i18n]')) n.textContent = t(n.dataset.i18n);
  for (const n of document.querySelectorAll('[data-i18n-html]')) n.innerHTML = t(n.dataset.i18nHtml); // trusted strings from i18n.js
  for (const n of document.querySelectorAll('[data-i18n-ph]')) n.placeholder = t(n.dataset.i18nPh);
  for (const n of document.querySelectorAll('[data-i18n-aria]')) n.setAttribute('aria-label', t(n.dataset.i18nAria));
  for (const b of document.querySelectorAll('[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
  $('#methodHead').replaceChildren(...t('method.th').map(h => el('th', {}, h)));
  $('#methodRows').replaceChildren(...t('method.rows_html').map(r => {
    const tr = el('tr', {}, el('td', {}, r[0]), el('td', {}, r[1]), el('td'));
    tr.lastChild.innerHTML = r[2]; // trusted
    return tr;
  }));
  $('#limits').replaceChildren(...t('method.limitList_html').map(h => { const li = el('li'); li.innerHTML = h; return li; }));
}

function switchLang(next) {
  if (next === lang) return;
  setLang(next);
  applyStatic();
  renderWeights();
  renderSaved();
  if (state.result) {
    for (const c of state.result.cands) { c.signals = computeSignals(c, state.result.ctx); delete c.aiExplain; }
    renderResults();
  }
  if (state.why) renderWhy(state.why);
  if ($('#detail').open && state.detailFor) openDetail(state.detailFor);
}

// ---------- weights ----------
// Sliders set relative importance (0–10); the share of the score is shown next to each.
function renderWeights() {
  const outs = {};
  const showShares = () => {
    const shares = weightShares(state.weights);
    for (const { key } of SIGNALS) outs[key].textContent = state.weights[key] > 0 ? Math.round(shares[key] * 100) + '%' : t('w.off');
  };
  $('#weights').replaceChildren(el('p', { class: 'fine' }, t('w.hint')), ...SIGNALS.map(({ key }) => {
    outs[key] = el('output');
    const input = el('input', { type: 'range', min: 0, max: 10, step: 1, value: state.weights[key],
      'aria-label': t('weight', sigLabel(key)),
      oninput: e => { state.weights[key] = +e.target.value; showShares(); store.set('fm-weights-v2', state.weights); renderResults(); } });
    return el('label', { class: 'weight' }, el('span', {}, sigLabel(key)), input, outs[key]);
  }));
  showShares();
}

// ---------- results ----------
function reasonLine(c) {
  const parts = [t('card.papers', c.works.length, recentWorks(c.works, state.result.ctx.year).length)];
  if (c.collab.status === 'ok') {
    if (c.collab.direct.length) parts.push(t('card.direct'));
    else if (c.collab.shared.length) parts.push(t('card.shared', c.collab.shared.length));
  }
  if (c.nih.status === 'ok' && c.nih.projects.length) parts.push(t('card.nih', c.nih.projects.length));
  return parts.join(' · ');
}

function bars(c) {
  return el('div', { class: 'bars' }, SIGNALS.map(({ key }) => {
    const s = c.signals[key];
    const off = s.status !== 'ok';
    const unweighted = !(state.weights[key] > 0);
    return el('div', { class: 'bar' + (off ? ' off' : '') + (unweighted ? ' muted' : ''), title: s.detail + (unweighted ? ' · ' + t('w.off') : '') },
      el('span', {}, sigLabel(key)),
      el('i', {}, el('b', { style: `width:${off ? 0 : Math.round(s.value * 100)}%` })),
      el('em', {}, off ? ({ failed: t('bar.failed'), pending: t('bar.pending') }[s.status] || '—') : Math.round(s.value * 100)));
  }));
}

function ranked() { return rank(state.result.cands, state.weights); }

function renderResults() {
  const r = state.result;
  if (!r) return;
  const list = ranked();
  $('#summary').textContent = t('results.summary', r.totalHits, r.worksCount, list.length)
    + (r.user ? t('results.userOn', r.user.display_name) : t('results.userOff'));
  $('#queryShown').textContent = t('results.query') + r.query;
  $('#results').replaceChildren(...list.map((c, i) => el('li', { class: 'card' },
    el('div', { class: 'rank' }, String(i + 1).padStart(2, '0')),
    el('div', { class: 'main' },
      el('h3', {}, c.name),
      el('p', { class: 'inst' }, c.institution || t('card.unknownInst'), el('small', {}, ' · ' + t('inst.' + c.institutionSource))),
      el('p', { class: 'reason' }, reasonLine(c)),
      bars(c),
      el('div', { class: 'actions' },
        el('button', { class: 'btn-quiet', onclick: () => openDetail(c) }, t('card.evidence')),
        saveButton(c))),
    el('div', { class: 'score' }, el('strong', {}, String(c.total.score), el('sub', {}, '/100')),
      el('small', {}, t('card.basis', c.total.used, c.total.active))),
  )));
}

// ---------- saved ----------
function saved() { return store.get('fm-saved', []); }
function saveButton(c) {
  const label = on => (on ? '★ ' + t('card.saved') : '☆ ' + t('card.save'));
  const isSaved = saved().some(s => s.id === c.id);
  return el('button', { class: 'btn-quiet' + (isSaved ? ' on' : ''), onclick: e => {
    let list = saved();
    if (list.some(s => s.id === c.id)) list = list.filter(s => s.id !== c.id);
    else list.unshift({ id: c.id, name: c.name, institution: c.institution, score: c.total.score,
      query: state.result.label, date: new Date().toISOString().slice(0, 10) });
    store.set('fm-saved', list);
    const on = list.some(s => s.id === c.id);
    e.target.textContent = label(on);
    e.target.classList.toggle('on', on);
    renderSaved();
  } }, label(isSaved));
}
function renderSaved() {
  const list = saved();
  $('#savedCount').textContent = list.length;
  $('#saved').replaceChildren(...(list.length ? list.map(s => el('li', {},
    el('div', { class: 'saved-row' },
      link('https://openalex.org/' + s.id, s.name),
      el('span', { class: 'muted' }, `${s.institution || ''} · ${s.score} ${t('saved.pts')} · “${s.query}” · ${s.date}`),
      el('span', { class: 'saved-actions' },
        el('button', { class: 'btn-quiet', onclick: () => runHiring(s) }, t(hiringCache()[s.id] ? 'hire.recheck' : 'hire.check')),
        el('button', { class: 'btn-quiet', onclick: () => { store.set('fm-saved', saved().filter(x => x.id !== s.id)); renderSaved(); renderResults(); } }, t('saved.remove')))),
    hiringBlock(s)))
    : [el('li', { class: 'muted' }, t('saved.empty'))]));
}

// ---------- explicit hiring check (saved researchers only; never scored) ----------
const hiringBusy = new Set();
const hiringErrors = new Map();
function hiringCache() { return store.get('fm-hiring', {}); }

function manualHiringLinks(s) {
  const g = q => 'https://www.google.com/search?q=' + encodeURIComponent(q);
  const n = `"${s.name}"`;
  return el('p', { class: 'fine' }, t('hire.manual'), ' ',
    ...[[`https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(s.name + ' postdoc')}`, 'LinkedIn Jobs'],
      [`https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(s.name + ' hiring postdoc')}`, t('hire.linkedinPosts')],
      [g(`site:nature.com/naturecareers ${n}`), 'Nature Careers'],
      [g(`site:jobs.sciencecareers.org ${n}`), 'Science Careers'],
      [g(`${n} ${s.institution || ''} lab "join us" OR "open positions" OR "we are hiring"`), t('hire.labSite')]]
      .flatMap(([href, text], i) => i ? [' · ', link(href, text)] : [link(href, text)]));
}

function hiringBlock(s) {
  if (hiringBusy.has(s.id)) return el('div', { class: 'hiring' }, el('p', { class: 'status busy' }, t('hire.busy')));
  const err = hiringErrors.get(s.id);
  const r = hiringCache()[s.id];
  if (!r && !err) return null;
  return el('div', { class: 'hiring' },
    err ? el('p', { class: 'status error' }, err) : null,
    r ? [
      el('p', { class: 'fine' }, t('hire.checked', r.checked)),
      r.findings.length ? el('ul', {}, r.findings.map(f => el('li', {},
        el('span', { class: 'pill' + (f.status === 'verified' ? '' : ' off') }, t(f.status === 'verified' ? 'hire.verified' : 'hire.unverified')), ' ',
        el('b', {}, f.position || t('hire.position')), f.date ? ` · ${f.date}` : '', ' · ', link(f.url, f.source || new URL(f.url).hostname),
        f.quote ? el('blockquote', {}, f.quote) : null)))
        : el('p', {}, t('hire.none')),
      r.note ? el('p', { class: 'fine' }, 'AI: ' + r.note) : null,
      r.dropped ? el('p', { class: 'fine' }, t('hire.dropped', r.dropped)) : null,
    ] : null,
    manualHiringLinks(s),
    el('p', { class: 'fine' }, t('hire.disclaimer')));
}

async function runHiring(s) {
  if (hiringBusy.has(s.id)) return;
  hiringBusy.add(s.id);
  hiringErrors.delete(s.id);
  renderSaved();
  try {
    const r = await checkHiring(s);
    store.set('fm-hiring', { ...hiringCache(), [s.id]: { ...r, checked: new Date().toISOString().slice(0, 10) } });
  } catch (err) {
    hiringErrors.set(s.id, err.message);
  } finally {
    hiringBusy.delete(s.id);
    renderSaved();
  }
}

// ---------- detail ----------
function projectList(list, empty) {
  if (!list.length) return el('p', { class: 'meta' }, empty);
  return el('ul', {}, list.map(p => el('li', {}, link(p.url, p.number), ` ${p.role}${p.subprojects ? t('d.subprojects', p.subprojects) : ''} · ${p.start.slice(0, 4)}–${p.end.slice(0, 4)} · ${p.org}`,
    p.title ? el('br') : null, p.title ? el('small', {}, p.title) : null)));
}

function workLinks(w) {
  return [w.doi && link(w.doi, 'DOI'), w.pmid && link(w.pmid, 'PubMed'), link('https://openalex.org/' + w.id, 'OpenAlex')]
    .filter(Boolean).flatMap((a, i) => i ? [' · ', a] : [a]);
}

function openDetail(c) {
  state.detailFor = c;
  const year = state.result.ctx.year;
  const awards = distinctAwards(recentWorks(c.works, year));
  const section = (title, ...body) => el('section', {}, el('h4', {}, title), ...body);
  const signalRows = SIGNALS.map(({ key }) => {
    const s = c.signals[key];
    return el('li', {}, el('b', {}, sigLabel(key)), ' ',
      el('span', { class: 'pill' + (s.status === 'ok' ? '' : ' off') },
        s.status === 'ok' ? Math.round(s.value * 100) + ' / 100' : t({ failed: 'd.pillFailed', pending: 'd.pillPending' }[s.status] || 'd.pillOff')),
      ' ', s.detail);
  });

  let collabBody;
  const cl = c.collab;
  if (cl.status === 'ok' && (cl.direct.length || cl.shared.length)) {
    collabBody = el('ul', {},
      cl.direct.map(w => el('li', {}, t('d.directLabel'), link('https://openalex.org/' + w.id, w.title), ` (${w.year})`)),
      cl.shared.slice(0, 8).map(s => el('li', {}, t('d.you') + ' → ',
        link('https://openalex.org/' + s.userWork.id, t('d.coPaper', s.userWork.year)), ' → ',
        el('b', {}, s.name), ' → ',
        link('https://openalex.org/' + s.candWork.id, t('d.coPaper', s.candWork.year)), ` → ${c.name}`)));
  } else {
    collabBody = el('p', { class: 'meta' }, c.signals.collab.detail);
  }

  const q = encodeURIComponent(`"${c.name}" lab postdoc position ${c.institution || ''}`);
  $('#dialogBody').replaceChildren(
    el('h2', {}, c.name),
    el('p', { class: 'inst' }, c.institution || t('card.unknownInst'), el('small', {}, ` (${t('inst.' + c.institutionSource)})`),
      c.hIndex != null ? t('d.hindex', c.hIndex) : '', t('d.works', c.worksCount)),
    el('p', { class: 'meta' }, t('d.topics') + (c.topicNames.join('; ') || '—')),
    section(t('d.score', c.total?.score ?? '—'), el('ul', { class: 'signals' }, signalRows)),
    section(t('d.papers'), el('ol', { class: 'works' }, c.works.slice(0, 10).map(w =>
      el('li', {}, w.title || t('untitled'), el('br'), el('small', {}, `${w.year} · ${roleLabel(w.role)} · `, ...workLinks(w)))))),
    section(t('d.nih'), c.nih.status === 'ok'
      ? [projectList(c.nih.projects, t('d.nihNone')),
         c.nih.nameOnly.length ? el('div', {}, el('p', { class: 'note' }, t('d.nihNameOnly')),
           projectList(c.nih.nameOnly.slice(0, 5), '')) : null]
      : el('p', { class: 'meta' }, c.signals.funding.detail),
      el('p', { class: 'note' }, t('d.nihNote'), link('https://www.nsf.gov/awardsearch/', 'NSF Award Search'), t('d.nihNote2'))),
    section(t('d.awards'), awards.length
      ? el('ul', {}, awards.slice(0, 6).map(a => el('li', {}, `${a.funder} ${a.awardId}`, a.name ? ` — ${a.name}` : '',
          t('d.see'), link('https://openalex.org/' + a.work.id, t('d.paper')))))
      : el('p', { class: 'meta' }, t('d.awardsNone')),
      el('p', { class: 'note' }, t('d.awardsNote'))),
    section(t('d.collab'), collabBody),
    section(t('d.ai'), aiExplainBlock(c)),
    section(t('d.verify'), el('ul', {},
      el('li', {}, t('d.verifyPos'), link(`https://www.google.com/search?q=${encodeURIComponent(`"${c.name}" ${c.institution || ''} faculty`)}`, t('d.verifyPosLink'))),
      el('li', {}, t('d.verifyHire'), link(`https://www.google.com/search?q=${q}`, t('d.verifyHireLink')), t('d.verifyHireNote')),
      el('li', {}, t('d.verifyId'), c.orcid ? link(c.orcid, 'ORCID') : t('d.noOrcid'), ' · ', link('https://openalex.org/' + c.id, t('d.oaPage')),
        t('d.verifyIdNote')))),
  );
  if (!$('#detail').open) $('#detail').showModal();
}

// ---------- AI ----------
function sourceLink(id, c) {
  if (/^W\d+$/.test(id)) return link('https://openalex.org/' + id, id);
  const p = c.nih.projects?.find(x => x.number === id);
  if (p) return link(p.url, id);
  return el('span', { class: 'pill' }, id === 'collab' ? t('d.collabSrc') : id);
}

function aiExplainBlock(c) {
  const box = el('div', { class: 'ai-explain' });
  const show = r => box.replaceChildren(...[ // replaceChildren would print null as text
    el('ul', {}, r.sentences.map(s => el('li', {}, s.text, ' ',
      el('small', {}, '[', ...s.sources.flatMap((id, i) => i ? [', ', sourceLink(id, c)] : [sourceLink(id, c)]), ']')))),
    r.sentences.length ? null : el('p', { class: 'meta' }, t('d.aiNone')),
    r.dropped ? el('p', { class: 'note' }, t('d.aiDropped', r.dropped)) : null,
    el('p', { class: 'note' }, t('d.aiWarn'))].filter(Boolean));
  if (c.aiExplain) { show(c.aiExplain); return box; }
  const button = el('button', { class: 'btn-quiet', onclick: async () => {
    button.disabled = true;
    button.textContent = t('d.aiBusy');
    try {
      c.aiExplain = await explain(c, state.result.query);
      show(c.aiExplain);
    } catch (err) {
      button.disabled = false;
      button.textContent = t('d.aiRetry');
      box.append(el('p', { class: 'status error' }, err.message));
    }
  } }, t('d.aiButton'));
  box.append(button, el('p', { class: 'note' }, t('d.aiSend')));
  return box;
}

function fillConcepts(r, label) {
  ['#c1', '#c2', '#c3'].forEach((id, i) => { $(id).value = (r.concepts[i] || []).join(', '); });
  $('#cx').value = r.exclude.join(', ');
  if (r.orcid && !$('#orcid').value.trim()) $('#orcid').value = r.orcid;
  return t('ai.filled', label, r.note, r.orcid);
}

async function runAI(task) {
  const status = $('#aiStatus');
  const controls = document.querySelectorAll('.ai-actions button, .ai-actions input');
  status.hidden = false;
  status.className = 'status busy';
  status.textContent = t('ai.busy');
  controls.forEach(b => { b.disabled = true; });
  try {
    status.textContent = await task();
    status.className = 'status';
  } catch (err) {
    status.className = 'status error';
    status.textContent = err.message;
  } finally {
    controls.forEach(b => { b.disabled = false; });
  }
}

// ---------- why isn't this person listed? ----------
function renderWhy(w) {
  state.why = w;
  const out = $('#whyOut');
  if (w.error) { out.replaceChildren(el('p', { class: 'status error' }, w.error)); return; }
  if (w.busy) { out.replaceChildren(el('p', { class: 'status busy' }, t('why.busy'))); return; }
  if (w.profiles) {
    if (!w.profiles.length) { out.replaceChildren(el('p', { class: 'meta' }, t('why.noMatch'))); return; }
    out.replaceChildren(el('p', { class: 'meta' }, t('why.pick')), el('div', { class: 'pick' }, w.profiles.map(a =>
      el('button', { class: 'btn-quiet', onclick: () => runWhyFor(a) },
        `${a.display_name} — ${t('why.profile', a.works_count, a.last_known_institutions?.[0]?.display_name)}`))));
    return;
  }
  const d = w.diag;
  const r = state.result;
  const head = el('p', { class: 'verdict' }, link('https://openalex.org/' + d.id, d.name));
  const parts = [];
  const positions = () => d.works?.length ? [el('p', { class: 'meta' }, t('why.positions')), el('ul', {}, d.works.slice(0, 6).map(x =>
    el('li', {}, link('https://openalex.org/' + x.id, x.title || t('untitled')), ` (${x.year}) — `, t('why.pos', t('pos.' + x.position), x.corr, x.us))))] : [];
  switch (d.kind) {
    case 'listed': {
      const i = ranked().findIndex(c => c.id === d.id);
      parts.push(el('p', {}, t('why.listed', i + 1)));
      break;
    }
    case 'nonUS': parts.push(el('p', {}, t('why.nonUS', d.inst))); break;
    case 'zero':
      parts.push(el('p', {}, t('why.zero', d.recentTotal, d.from)),
        el('p', { class: 'meta' }, t('why.perConcept')),
        el('ul', {}, d.perConcept.map(p => el('li', {}, t('why.conceptLine', p.i, p.terms.join(', '), p.n)))));
      if (d.excluded) parts.push(el('p', {}, t('why.exclusion', d.excluded)));
      parts.push(el('p', { class: 'tip' }, t('why.tipZero')));
      break;
    case 'notPI': parts.push(el('p', {}, t('why.matched', d.matched, d.recentTotal)), el('p', {}, t('why.notPI')), ...positions()); break;
    case 'notRetrieved': parts.push(el('p', {}, t('why.matched', d.matched, d.recentTotal)), el('p', {}, t('why.notRetrieved', r.totalHits)), ...positions()); break;
    case 'belowCut': parts.push(el('p', {}, t('why.matched', d.matched, d.recentTotal)), el('p', {}, t('why.belowCut', d.rank, d.pool)), ...positions()); break;
    default: parts.push(el('p', {}, t('why.matched', d.matched, d.recentTotal)), el('p', {}, t('why.droppedLater')));
  }
  out.replaceChildren(head, ...parts);
}

async function runWhyFor(author) {
  const result = state.result;
  renderWhy({ busy: true });
  try {
    const diag = await diagnose(author, result, opts());
    if (state.result === result) renderWhy({ diag });
  } catch (err) {
    renderWhy({ error: err.message });
  }
}

async function runWhy(e) {
  e.preventDefault();
  const input = $('#whyInput').value.trim();
  if (!state.result) return renderWhy({ error: t('why.needSearch') });
  if (!input) return renderWhy({ error: t('why.needName') });
  const button = $('#whyGo');
  button.disabled = true;
  renderWhy({ busy: true });
  try {
    const profiles = await findProfiles(input, opts());
    if (profiles.length === 1) await runWhyFor(profiles[0]);
    else renderWhy({ profiles });
  } catch (err) {
    renderWhy({ error: err.message });
  } finally {
    button.disabled = false;
  }
}

// ---------- funding (loaded after the cards are shown) ----------
async function attachFunding(result, status) {
  const base = status.textContent;
  status.textContent = base + t('fund.checking');
  const funding = await lookupFunding(result.cands);
  if (state.result !== result) return; // a newer search replaced this one
  for (const c of result.cands) {
    c.nih = funding.get(c.id);
    c.signals = computeSignals(c, result.ctx);
  }
  renderResults();
  const first = result.cands[0]?.nih.status;
  status.textContent = base + ({ ok: t('fund.ok'), failed: t('fund.failed'), disabled: t('fund.off') }[first] || '');
}

// ---------- search ----------
async function runSearch(e) {
  e.preventDefault();
  const status = $('#status');
  const button = $('#go');
  button.disabled = true;
  status.className = 'status busy';
  const apiKey = $('#apiKey').value.trim();
  store.set('fm-apikey', apiKey);
  store.set('fm-orcid', $('#orcid').value.trim());
  const t0 = performance.now();
  try {
    state.result = await search({
      groups: ['#c1', '#c2', '#c3'].map(id => parseTerms($(id).value)), exclude: parseTerms($('#cx').value), userInput: $('#orcid').value, apiKey,
      onProgress: m => { status.textContent = m; },
    });
    state.why = null;
    $('#whyOut').replaceChildren();
    status.className = 'status';
    status.textContent = t('run.done', ((performance.now() - t0) / 1000).toFixed(1));
    $('#resultsSection').hidden = false;
    $('#whySection').hidden = false;
    renderResults();
    $('#resultsSection').scrollIntoView({ behavior: 'smooth' });
    await attachFunding(state.result, status);
  } catch (err) {
    status.className = 'status error';
    status.textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// ---------- wiring ----------
$('#searchForm').addEventListener('submit', runSearch);
$('#whyForm').addEventListener('submit', runWhy);
$('#detail').addEventListener('click', e => { if (e.target.matches('#detail, .close')) $('#detail').close(); });
$('#resetWeights').addEventListener('click', () => { state.weights = { ...DEFAULT_WEIGHTS }; store.set('fm-weights-v2', state.weights); renderWeights(); renderResults(); });
for (const b of document.querySelectorAll('[data-c1]')) b.addEventListener('click', () => { for (const k of ['c1', 'c2', 'c3', 'cx']) $('#' + k).value = b.dataset[k]; });
for (const b of document.querySelectorAll('[data-lang]')) b.addEventListener('click', () => switchLang(b.dataset.lang));
$('#aiDescribe').addEventListener('click', () => runAI(async () => {
  const text = $('#aiDesc').value.trim();
  if (!text) throw new Error(t('ai.needDesc'));
  return fillConcepts(await conceptsFromDescription(text), t('ai.fromDesc'));
}));
$('#aiExpand').addEventListener('click', () => runAI(async () => {
  const groups = ['#c1', '#c2', '#c3'].map(id => parseTerms($(id).value));
  buildQuery(groups); // throws the usual message when every box is empty
  return fillConcepts(await expandConcepts(groups.filter(g => g.length), parseTerms($('#cx').value)), t('ai.fromExpand'));
}));
$('#aiCV').addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) runAI(async () => fillConcepts(await conceptsFromCV(file), t('ai.fromCV', file.name)));
});
$('#apiKey').value = store.get('fm-apikey', '');
$('#orcid').value = store.get('fm-orcid', '');
applyStatic();
renderWeights();
renderSaved();
