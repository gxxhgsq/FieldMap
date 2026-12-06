import { t } from './i18n.js?v=20261210';
// Thin OpenAlex client: CORS-enabled, no account required.
// Without an API key, OpenAlex shares a small free daily budget per IP address.
const BASE = 'https://api.openalex.org';

export function shortId(id) {
  return String(id || '').replace('https://openalex.org/', '');
}

// HTTP 429 means either a short burst limit or an exhausted daily budget.
// Burst limits clear within seconds, so retry with backoff before giving up.
export async function oa(path, params = {}, { apiKey = '', retries = 3 } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  if (apiKey) url.searchParams.set('api_key', apiKey);
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url);
    } catch {
      throw new Error(t('oa.offline'));
    }
    if (response.ok) return response.json();
    const remaining = parseFloat(response.headers.get('X-RateLimit-Remaining-USD'));
    const exhausted = response.status === 429 && remaining <= 0;
    if ((response.status === 429 || response.status >= 500) && !exhausted && attempt < retries) {
      const wait = parseFloat(response.headers.get('Retry-After')) * 1000 || 1000 * 2 ** attempt;
      await new Promise(r => setTimeout(r, Math.min(wait, 8000)));
      continue;
    }
    if (exhausted) {
      throw new Error(t('oa.budget'));
    }
    if (response.status === 429) throw new Error(t('oa.burst'));
    throw new Error(t('oa.http', response.status));
  }
}

export async function resolveUser(input, opts) {
  const raw = input.trim();
  if (!raw) return null;
  const orcid = raw.match(/(\d{4}-\d{4}-\d{4}-\d{3}[\dX])/i);
  const openalex = raw.match(/\b(A\d{5,})\b/i);
  let path;
  if (orcid) path = '/authors/orcid:' + orcid[1].toUpperCase();
  else if (openalex) path = '/authors/' + openalex[1].toUpperCase();
  else throw new Error(t('oa.badId'));
  try {
    return await oa(path, { select: 'id,display_name,orcid,last_known_institutions' }, opts);
  } catch (e) {
    if (/HTTP 404/.test(e.message)) throw new Error(t('oa.notFound'));
    throw e;
  }
}
