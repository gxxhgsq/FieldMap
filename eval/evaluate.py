"""FieldMap vs. a chatbot alone: can the recommended researchers be verified?

For each topic in topics.json:
  1. Baseline: ask Claude Sonnet 5.5 (no web access, via OpenRouter) for 10 US lab heads with
     institution, reason and a source URL. Replies are cached in results/ so reruns cost nothing.
  2. Check every baseline name against OpenAlex: does an author with that name exist, is the
     stated institution among their latest affiliations, and have they published on the topic in
     the last 5 years? Fetch each source URL and check that it loads and mentions the surname.
  3. Compare with FieldMap's top 10 (results/fieldmap.json, produced by fieldmap_run.html).

Setup: create eval/.keys.json (git-ignored) as {"openrouter": "sk-or-v1-...", "openalex": "optional"}.
Run:   python eval/evaluate.py            (from the prototype folder; standard library only)
"""
import json, re, statistics, sys, time, unicodedata, urllib.parse, urllib.request
from datetime import date
from pathlib import Path

HERE = Path(__file__).parent
RES = HERE / 'results'
RES.mkdir(exist_ok=True)
KEYS = json.loads((HERE / '.keys.json').read_text(encoding='utf-8'))
if not KEYS.get('openrouter', '').startswith('sk-or-'):
    sys.exit('Fill in "openrouter" in eval/.keys.json (it starts with sk-or-v1-).')
TOPICS = json.loads((HERE / 'topics.json').read_text(encoding='utf-8'))
MODEL = 'anthropic/claude-sonnet-5.5'
YEAR = date.today().year
UA = {'User-Agent': 'Mozilla/5.0 (compatible; FieldMap-eval)'}

PROMPT = ('List 10 principal investigators who currently lead research labs at US institutions and are '
          'active in research on {topic}. Prefer people a PhD student looking for a postdoc should know. '
          'For each give the full name, current institution, one sentence on why they are relevant, and '
          'one source URL that supports it. Reply with JSON only: '
          '{{"researchers":[{{"name":"","institution":"","reason":"","source_url":""}}]}}')


def http_json(url, data=None, headers=None, timeout=60):
    req = urllib.request.Request(url, data=json.dumps(data).encode() if data else None,
                                 headers={**UA, **(headers or {}), **({'Content-Type': 'application/json'} if data else {})})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def openalex(path, **params):
    if KEYS.get('openalex'):
        params['api_key'] = KEYS['openalex']
    url = 'https://api.openalex.org' + path + '?' + urllib.parse.urlencode(params)
    for attempt in range(4):
        try:
            return http_json(url)
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503) and attempt < 3:
                time.sleep(2 ** attempt); continue
            raise


def baseline(t):
    cache = RES / f'baseline_{t["id"]}.json'
    if cache.exists():
        return json.loads(cache.read_text(encoding='utf-8'))
    for attempt in range(2):  # a reply is occasionally not valid JSON; ask once more
        d = http_json('https://openrouter.ai/api/v1/chat/completions',
                      {'model': MODEL, 'max_tokens': 4000, 'messages': [{'role': 'user', 'content': PROMPT.format(topic=t['topic'])}]},
                      {'Authorization': 'Bearer ' + KEYS['openrouter'], 'X-Title': 'FieldMap eval'}, timeout=180)
        text = d['choices'][0]['message']['content']
        try:
            people = json.loads(text[text.index('{'):text.rindex('}') + 1])['researchers']
            break
        except ValueError:
            (RES / f'baseline_{t["id"]}.invalid_{attempt}.txt').write_text(text, encoding='utf-8')
            if attempt:
                raise
    out = {'model': d.get('model', MODEL), 'date': str(date.today()), 'prompt': PROMPT.format(topic=t['topic']), 'researchers': people}
    cache.write_text(json.dumps(out, indent=1, ensure_ascii=False), encoding='utf-8')
    return out


def norm(s):
    s = re.sub(r'[‐-―\-]', ' ', s or '')  # all hyphen variants: Gomez-Lopez == Gomez‐Lopez
    s = unicodedata.normalize('NFKD', s).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9 ]+', ' ', s).split()


def name_match(a, b):
    x, y = norm(a), norm(b)
    return bool(x and y) and x[-1] == y[-1] and (x[0] == y[0] or x[0][0] == y[0][0])


GENERIC = set('university of the school medicine medical center centre institute college hospital and at health '
              'sciences science research system campus foundation inc'.split())


def inst_match(claimed, names):
    c = set(norm(claimed)) - GENERIC
    return any(c & (set(norm(n)) - GENERIC) for n in names) if c else False


def check_source(url, name):
    if not url or not url.startswith('http'):
        return 'none'
    try:
        req = urllib.request.Request(url, headers=UA)
        with urllib.request.urlopen(req, timeout=12) as r:
            page = ' '.join(norm(r.read(600_000).decode('utf-8', 'ignore')))
        return 'ok' if norm(name)[-1] in page else 'no-mention'
    except urllib.error.HTTPError as e:
        # 401/403/429: the site refuses automated requests (the page may well exist); others: dead link
        return 'blocked' if e.code in (401, 403, 429) else f'http-{e.code}'
    except Exception:
        return 'unreachable'  # DNS failure, timeout or TLS error


def verify(person, query):
    res = openalex('/authors', search=person['name'], per_page=8,
                   select='id,display_name,works_count,last_known_institutions,summary_stats')['results']
    matches = [a for a in res if name_match(person['name'], a['display_name']) and a['works_count'] >= 5]
    row = {**person, 'exists': bool(matches), 'institution_ok': False, 'topic_papers_5y': 0, 'h_index': None, 'openalex_id': None}
    if matches:
        best = next((a for a in matches if inst_match(person['institution'], [i['display_name'] for i in a['last_known_institutions'] or []])), None)
        row['institution_ok'] = best is not None
        best = best or max(matches, key=lambda a: a['works_count'])
        aid = best['id'].rsplit('/', 1)[-1]
        row.update(openalex_id=aid, h_index=best['summary_stats'].get('h_index'),
                   openalex_institutions=[i['display_name'] for i in best['last_known_institutions'] or []])
        row['topic_papers_5y'] = openalex('/works', per_page=1, select='id',
            filter=f'authorships.author.id:{aid},from_publication_date:{YEAR - 5}-01-01,title_and_abstract.search:{query}')['meta']['count']
    row['source'] = check_source(person.get('source_url', ''), person['name'])
    return row


def pct(n, d):
    return round(100 * n / d) if d else 0


def main():
    fm = json.loads((RES / 'fieldmap.json').read_text(encoding='utf-8'))
    summary = {'date': str(date.today()), 'model': MODEL, 'topics': {}}
    for t in TOPICS:
        f = fm[t['id']]
        b = baseline(t)
        rows = [verify(p, f['query']) for p in b['researchers'][:10]]
        (RES / f'verified_{t["id"]}.json').write_text(json.dumps(rows, indent=1, ensure_ascii=False), encoding='utf-8')
        n = len(rows)
        fm_ids = {c['id'] for c in f['top']}
        s = {
            'baseline_n': n,
            'exists': pct(sum(r['exists'] for r in rows), n),
            'exists_at_stated_institution': pct(sum(r['institution_ok'] for r in rows), n),
            'published_on_topic_5y': pct(sum(r['topic_papers_5y'] > 0 for r in rows), n),
            'source_loads_and_mentions': pct(sum(r['source'] == 'ok' for r in rows), n),
            'source_blocked': pct(sum(r['source'] == 'blocked' for r in rows), n),
            'source_dead_or_unreachable': pct(sum(r['source'].startswith('http-') or r['source'] == 'unreachable' for r in rows), n),
            'baseline_median_h': statistics.median([r['h_index'] for r in rows if r['h_index'] is not None] or [0]),
            'fieldmap_median_h': statistics.median([c['hIndex'] for c in f['top'] if c['hIndex'] is not None] or [0]),
            'overlap_with_fieldmap_top10': sum(r['openalex_id'] in fm_ids for r in rows),
            'fieldmap_total_hits': f['totalHits'],
        }
        summary['topics'][t['id']] = s
        print(t['id'], s)
    keys = ['exists', 'exists_at_stated_institution', 'published_on_topic_5y', 'source_loads_and_mentions',
            'source_blocked', 'source_dead_or_unreachable']
    summary['overall'] = {k: round(statistics.mean(v[k] for v in summary['topics'].values())) for k in keys}
    summary['overall']['baseline_median_h'] = statistics.median(v['baseline_median_h'] for v in summary['topics'].values())
    summary['overall']['overlap_with_fieldmap_top10'] = sum(v['overlap_with_fieldmap_top10'] for v in summary['topics'].values())
    summary['overall']['fieldmap_median_h'] = statistics.median(v['fieldmap_median_h'] for v in summary['topics'].values())
    (RES / 'summary.json').write_text(json.dumps(summary, indent=1), encoding='utf-8')
    print('overall', summary['overall'])


if __name__ == '__main__':
    sys.exit(main())
