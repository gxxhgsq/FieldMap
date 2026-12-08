# FieldMap

Find the US life-science labs that work on your research question, with
evidence for every claim.

FieldMap helps PhD students and postdocs find US lab heads by research topic.
It ranks people with one transparent score, links every claim to a public
source (OpenAlex, DOI, PubMed, NIH RePORTER), and uses an LLM only for wording
tasks whose output the page can check.

- **Live app:** `https://gxxhgsq.github.io/FieldMap/`
- **Project report:** `https://gxxhgsq.github.io/FieldMap/showcase.html`
- **Slides:** [`dist/FieldMap_final_presentation.pptx`](dist/FieldMap_final_presentation.pptx)

Course final project, Introduction to AI Applications, December 2026.

## What it does

1. **Search by concepts.** The user enters up to three concept groups plus
   exclusions. Synonyms are OR-ed, concepts AND-ed and exclusions NOT-ed;
   multi-word terms match as exact phrases. FieldMap searches the titles and
   abstracts of OpenAlex articles from the last 5 years with a US institution.
   It analyses the 400 most relevant matches, plus every match by the 100
   authors with the most matching papers (counted over all matches with
   OpenAlex `group_by`), so prolific people are not missed when their papers
   fall outside the first 400.
2. **Find lab heads.** It keeps last and corresponding authors with a US
   affiliation (a proxy for PI), and drops people whose latest affiliation is
   outside the US. Candidates are ranked by the number of matching last- or
   corresponding-author papers; the top 30 are scored.
3. **Score five signals**, with adjustable weights:

   | Signal | Default share | Definition |
   |---|---|---|
   | Topic | 40% | Half: log-normalised relevance of matching papers. Half: research focus = matching ÷ (all papers in the last 5 years + 3), full at 50% |
   | Recent activity | 20% | Matching last- or corresponding-author papers in the last 3 years, full at 5 |
   | Collaboration | 20% | 1 if the user co-authored with the person, else shared co-authors ÷ 3. Needs the user's ORCID |
   | Funding | 20% | Active NIH RePORTER projects listing the person as PI, where the name and the awardee organisation both match (1 → 0.7, 2 → 0.9, 3+ → 1) |
   | Influence | 0% (off) | OpenAlex h-index ÷ 100, capped at 1. Only reorders the 30 candidates; never adds anyone |

   Weights are relative importance from 0 (off) to 10 (defaults 4/2/2/2/0);
   each signal's share is its weight divided by the sum, so they need not add
   up to 100. Signals that are off, or whose lookup failed, are excluded and
   the weights renormalised, so each person gets one score.
4. **Explain and diagnose.**
   - An evidence dialog lists papers, NIH projects, acknowledged grants and
     collaboration paths.
   - "Why isn't someone listed?" re-checks an expected researcher against the
     same query and reports the step that excluded them.
5. **AI helpers** (optional; Claude Sonnet 5.5 via OpenRouter):
   - Turn one sentence or a CV (PDF or TXT) into concepts.
   - Add synonyms.
   - Summarise the retrieved evidence. Sentences that cite evidence not shown
     on the page are dropped.
   - For saved researchers, find explicit job postings by web search. The
     relay fetches each page again and checks the quoted text before marking
     a posting "verified".

   The AI never chooses, adds or scores researchers.

The interface is in English, with a 中文 toggle.

## Repository layout

```
dist/                  static site (no build step) — deploy this folder
  index.html           the app
  showcase.html        project report page
  js/search.js         OpenAlex retrieval and candidate building
  js/scoring.js        pure scoring functions
  js/query.js          Boolean query builder
  js/reporter.js       NIH RePORTER matching (name + organisation)
  js/diagnose.js       "Why isn't someone listed?"
  js/ai.js             AI calls and validation of every model reply
  js/i18n.js           English / Chinese strings
  js/config.js         URL of the relay Worker
  test.html            unit tests on synthetic data
worker/
  reporter-proxy.js    Cloudflare Worker: NIH relay + fixed Claude tasks
  README.md            deployment guide (Chinese)
eval/
  topics.json          evaluation topics and FieldMap concepts
  fieldmap_run.html    runs the real FieldMap search for each topic
  evaluate.py          chatbot-alone baseline and verification
  results/             raw outputs and summary.json
.github/workflows/pages.yml   publishes dist/ to GitHub Pages
```

## Run locally

Requires Python 3 (only to serve files) and a modern browser. On Windows, double-click `start_fieldmap.bat`; it starts the server and opens the project report. Opening `index.html` directly as a file does not work, because browsers block JavaScript modules on `file://` pages. Otherwise:

```bash
cd dist
python -m http.server 8000
# open http://localhost:8000
```

Opening `index.html` directly with `file://` does not work, because browsers
block ES modules there.

- **Tests:** open `http://localhost:8000/test.html`. You should see
  `34/34 passed`.
- **Without the relay:** search, scoring, collaboration paths and the
  diagnosis still work, because they call OpenAlex directly. NIH funding is
  then marked "not scored" and excluded, and the AI buttons say the service is
  not configured.

OpenAlex needs no account. Without a key, everyone on one IP address shares a
free budget of $0.10 a day, and one search uses about $0.004. You can enter a
free personal key under **Advanced** in the page. It is stored only in your
browser.

## Deploy

1. **Site.** Push this repository to GitHub and set **Settings → Pages →
   Source** to "GitHub Actions". `.github/workflows/pages.yml` then publishes
   `dist/`.
2. **Relay** (optional; needed for NIH funding and AI). In the Cloudflare
   dashboard, create a Worker and paste in `worker/reporter-proxy.js`. Then
   set:
   - `ALLOWED_ORIGINS` (text): for example
     `https://<user>.github.io,http://localhost:8000`. Use the origin only, no
     path.
   - `OPENROUTER_API_KEY` (secret): needed for the AI features. Put a credit
     limit on this key, because anyone who can open the site can trigger AI
     requests.
   - `AI_MODEL` (text, optional): defaults to `anthropic/claude-sonnet-5.5`.
3. Put the Worker URL in `dist/js/config.js`.

Approximate costs (December 2026):

| Feature | Cost per use |
|---|---|
| AI concepts or summary | about $0.01 |
| CV | $0.01–0.03 |
| Hiring check | about $0.05 (estimate: two Exa searches at $0.007 each, plus model tokens) |

## Reproduce the evaluation

The evaluation asks whether a chatbot's recommendations can be verified, and
compares them with FieldMap's.

```bash
# from the repository root
python -m http.server 8001
# load http://127.0.0.1:8001/eval/fieldmap_run.html (or headless Chrome --dump-dom)
# and save the printed JSON as eval/results/fieldmap.json

# create eval/.keys.json (git-ignored): {"openrouter": "sk-or-v1-...", "openalex": "optional"}
python eval/evaluate.py
```

`evaluate.py` uses only the Python standard library.

1. **Baseline.** It asks Claude Sonnet 5.5, without web access, for 10 US lab
   heads per topic. The replies are cached in `eval/results/`.
2. **Checks.** It looks up each name in OpenAlex: does the person exist, at
   the stated institution, and have they published on the topic in the last 5
   years? It also fetches each source URL.
3. **Output.** It writes `eval/results/summary.json`. Copy that file to
   `dist/showcase/eval_summary.json` to update the report page.

## Status against the original proposal

- **Implemented:**
  - Keyword search.
  - Recommended researchers with reasons and traceable evidence.
  - Collaboration paths (you → shared co-author → candidate, and direct
    co-authorship).
  - Verified NIH funding.
  - CV-based search concepts.
  - An explicit-hiring check.
- **Simplified:** collaboration paths through advisers or shared institutions
  are not implemented.
- **Not implemented:**
  - Academic event recommendations.
  - An always-on service with email or SMS notifications.
  - A persistent candidate pool with periodic monitoring. An earlier prototype
    had one, but it was dropped in favour of one focused workflow.

## Limitations

- Last or corresponding authorship is a proxy for leading a lab. Check the
  person's current position and any openings on official pages.
- OpenAlex affiliations can lag, and authors who share a name can be merged or
  split.
- Funding covers NIH only.
- Only US institutions are covered.
- Matching depends on wording, and there is no spelling correction.
- The hiring check only finds openings that are posted publicly. LinkedIn
  cannot be fetched automatically, so LinkedIn results are shown as "not
  verified".
- AI summaries are checked for valid citations, not for faithfulness to the
  sources.

## Data sources

- [OpenAlex](https://docs.openalex.org/) (CC0)
- [NIH RePORTER API](https://api.reporter.nih.gov/)
- [OpenRouter](https://openrouter.ai/docs), model `anthropic/claude-sonnet-5.5`,
  with Exa web search for the hiring check

All accessed in December 2026.

---

Drafted with assistance from Codex (OpenAI) and revised with assistance from
Claude (Anthropic), based on the direction of Siqi Guo.
