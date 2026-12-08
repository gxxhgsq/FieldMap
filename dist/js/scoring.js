import { t } from './i18n.js?v=20261211';
// Pure scoring functions. Every signal is normalized to 0–1 and carries a status:
//   'ok'       – computed from retrieved evidence
//   'disabled' – not applicable (e.g. no user ID for collaborator paths)
//   'failed'   – the source query failed
// Disabled and failed signals are excluded and the remaining weights are renormalized,
// so a researcher always gets one score instead of an interval.

// Weights are relative importance (0–10), not percentages: the score divides by their sum,
// so they never need to add up to anything. Influence is off by default.
export const SIGNALS = [
  { key: 'topic', weight: 4 },
  { key: 'recent', weight: 2 },
  { key: 'collab', weight: 2 },
  { key: 'funding', weight: 2 },
  { key: 'influence', weight: 0 },
];

// Share of the total score each signal gets under the given weights (0–1).
export function weightShares(weights) {
  const sum = SIGNALS.reduce((s, { key }) => s + Math.max(0, Number(weights[key]) || 0), 0);
  return Object.fromEntries(SIGNALS.map(({ key }) => [key, sum ? Math.max(0, Number(weights[key]) || 0) / sum : 0]));
}

export const DEFAULT_WEIGHTS = Object.fromEntries(SIGNALS.map(s => [s.key, s.weight]));

const clamp01 = x => Math.max(0, Math.min(1, x));

export function recentWorks(works, year) {
  return works.filter(w => w.year >= year - 2);
}

export function distinctAwards(works) {
  const seen = new Map();
  for (const w of works) for (const a of w.awards || []) if (!seen.has(a.id)) seen.set(a.id, { ...a, work: w });
  return [...seen.values()];
}

// Research focus: share of the person's works (last 5 years) that match the query.
// The +3 in the denominator keeps a person with 1 matching paper out of 1 from scoring 100%.
export function focusShare(focus) {
  return focus && focus.total > 0 ? focus.matched / (focus.total + 3) : null;
}

// cand: { works, focus: {matched, total} | null, collab, nih }
// ctx:  { maxRelevance, year }
export function computeSignals(cand, ctx) {
  const relSum = cand.works.reduce((s, w) => s + (w.relevance || 0), 0);
  const relPart = ctx.maxRelevance > 0 ? Math.log1p(relSum) / Math.log1p(ctx.maxRelevance) : 0;
  const share = focusShare(cand.focus);
  const topic = share == null ? {
    status: 'ok', value: clamp01(relPart),
    detail: t('sig.topicNoFocus', cand.works.length),
  } : {
    status: 'ok', value: clamp01(0.5 * relPart + 0.5 * clamp01(share / 0.5)),
    detail: t('sig.topicFocus', cand.works.length, cand.focus.matched, cand.focus.total),
  };

  const recent = recentWorks(cand.works, ctx.year);
  const recentSignal = {
    status: 'ok',
    value: clamp01(Math.log2(1 + recent.length) / Math.log2(6)),
    detail: t('sig.recentDetail', ctx.year - 2, ctx.year, recent.length),
  };

  const c = cand.collab || { status: 'disabled' };
  let collab;
  if (c.status === 'ok') {
    const direct = c.direct?.length || 0;
    const shared = c.shared?.length || 0;
    collab = {
      status: 'ok',
      value: direct ? 1 : clamp01(shared / 3),
      detail: direct ? t('sig.direct', direct) : shared ? t('sig.shared', shared) : t('sig.noShared'),
    };
  } else {
    collab = { status: c.status, value: 0,
      detail: c.status === 'failed' ? t('sig.collabFailed') : t('sig.collabOff') };
  }

  const nih = cand.nih || { status: 'disabled' };
  let funding;
  if (nih.status === 'ok') {
    const n = nih.projects.length;
    funding = {
      status: 'ok',
      value: [0, 0.7, 0.9, 1][Math.min(n, 3)],
      detail: n ? t('sig.nihOk', n) : t('sig.nihNone') + (nih.nameOnly.length ? t('sig.nihNameOnly', nih.nameOnly.length) : ''),
    };
  } else {
    funding = { status: nih.status, value: 0, detail: t({ pending: 'sig.nihPending', failed: 'sig.nihFailed', disabled: 'sig.nihOff' }[nih.status] || 'sig.off') };
  }

  // Influence: the person's OpenAlex h-index across all fields, h ÷ 100, capped at 1.
  const influence = cand.hIndex == null
    ? { status: 'failed', value: 0, detail: t('sig.inflNone') }
    : { status: 'ok', value: clamp01(cand.hIndex / 100), detail: t('sig.inflDetail', cand.hIndex) };

  return { topic, recent: recentSignal, collab, funding, influence };
}

export function totalScore(signals, weights = DEFAULT_WEIGHTS) {
  let sum = 0, wsum = 0, used = 0;
  for (const { key } of SIGNALS) {
    const s = signals[key] || { status: 'disabled' };
    const w = Number(weights[key]) || 0;
    if (s.status !== 'ok' || w <= 0) continue;
    sum += w * s.value; wsum += w; used++;
  }
  const active = SIGNALS.filter(({ key }) => (signals[key]?.status || 'disabled') !== 'disabled' && (Number(weights[key]) || 0) > 0).length;
  return { score: wsum ? Math.round(100 * sum / wsum) : 0, used, active };
}

export function rank(cands, weights) {
  return cands
    .map(c => ({ ...c, total: totalScore(c.signals, weights) }))
    .sort((a, b) => b.total.score - a.total.score || b.works.length - a.works.length);
}
