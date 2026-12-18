# job-hunt-agent

A Claude Code plugin with a small TypeScript core that runs a job search every day: it finds postings, filters them with plain rules, scores fit with two LLM reviewers, leaves a short morning report, and adds the matches to my Google Sheet with Stage "To review". I review them in the Sheet. The scheduled run never applies, signs in or contacts anyone; the `apply` skill applies in a live session, and only after I say yes to each job.

## Architecture

Two halves with a hard line between them. **Claude** does only what needs a connector, a browser or judgement: it fetches postings, saves them verbatim, and scores fit. **Plain TypeScript** (`bin/jha`) does everything that can be tested: parsing, deduping, every filter rule, storage, the report and the Sheet plan. The two meet through files on disk and one SQLite database.

```mermaid
flowchart TB
  subgraph Night["Night: Cowork scheduled task (skills/nightly)"]
    direction TB
    Fetch["Claude fetches postings<br/>Indeed connector, built-in browser, board scripts"]
    Raw[("data/inbox/raw/&lt;day&gt;/")]
    Core["bin/jha (TypeScript)<br/>parse, prefilter, ingest, link check, gate"]
    DB[("data/jobs.db")]
    Judge["fit-judge + fit-reviewer<br/>subagents"]
    Report["data/reports/&lt;day&gt;.md"]
    Sheet["Google Sheet: MNC Pipeline<br/>Stage: To review"]
    Fetch -- "saved verbatim" --> Raw --> Core --> DB
    DB -- "candidates" --> Judge -- "scores" --> DB
    DB --> Report
    DB -- "matches, jha sheet-plan" --> Sheet
  end
  subgraph Morning["Morning: with me"]
    direction TB
    Review["I review in the Sheet:<br/>To apply, or delete the row"]
    Tailor["resume-tailor (optional, skills/review)"]
    Review -. "jha jd" .-> Tailor
  end
  Sheet --> Review
```

### Components

| Part | Kind | Where |
| --- | --- | --- |
| Scouts (Indeed connector; Naukri, LinkedIn Jobs, Wellfound, Instahyre and careers pages in the built-in browser) | Claude; raw output saved and parsed by code | `skills/nightly`, `src/indeed.ts` |
| Company job boards (Greenhouse, Lever, Workday public APIs) | code only: `jha boards` on the Mac, scheduled by launchd | `src/ats.ts`, `src/boards.ts`, `bin/boards-schedule` |
| Prefilter, ingest (dedupe by company/title/city and by JD text, 30-day cutoff, 404/410 link check) | code | `src/ingest.ts` |
| Company cache (MNC flag, ratings, salary, refreshed monthly) | code | `src/companies.ts` |
| Filter gate (MNC, level, years, location, remote work authorization, salary, ratings) | code | `src/gate.ts` |
| Fit judge + second reviewer | subagents | `agents/fit-judge.md`, `agents/fit-reviewer.md`, `skills/nightly` step 7 |
| Fit ingest | code | `src/fit.ts` |
| Morning report | code | `src/report.ts` -> `data/reports/<day>.md` |
| Sheet sync | Claude + code planner | `skills/nightly` step 9, `src/sheet.ts` |
| Resume tailoring for jobs in the Sheet (optional) | the resume-tailor skill, fed by `jha jd` | `skills/review`, `src/steps.ts` |
| Run steps (plan, gate, fit ingest, report) | code | `src/steps.ts` |
| Career profile from resume and vault | Claude | `skills/profile` -> `config/profile.md` |

The TypeScript core cannot call claude.ai connectors. Claude fetches, saves the connector output verbatim under `data/inbox/raw/<day>/`, and `bin/jha` parses, filters and stores it. The core validates everything it reads.

### Code layout

Four layers; imports only point down, and there are no import cycles.

| Layer | Modules | Job |
| --- | --- | --- |
| Entry | `cli.ts` | Reads arguments, calls one step, prints the result. No logic. |
| Steps | `steps.ts` | One function per `bin/jha` command (plan, hits, ingest, boards, companies-due, gate, fit, report, jd, doctor): reads and writes files, writes the day's notes. |
| Domain | `indeed.ts`, `ingest.ts`, `gate.ts`, `companies.ts`, `fit.ts`, `sheet.ts`, `report.ts`, `ats.ts` | Indeed result parsing, ingest (plus the dead-link check), filter rules, company facts and types, fit results, the Sheet write plan, the morning report, the board scripts. Pure logic over the database; no network except the link check. |
| Foundation | `db.ts`, `config.ts`, `names.ts`, `boards.ts`, `scrub.ts` | SQLite schema and row types, config loading and validation, company and place names, job board types, redaction of employer-internal terms. |

`ats.ts` holds `readBoard`, a self-contained function: `bin/jha boards` runs its source text in Node with each board's settings and a minimal DOMParser.

### Job lifecycle

Every posting is one row in `jobs`, and its `status` says where it is. Duplicates (same company, title and city, or the same JD text) are never stored.

```mermaid
stateDiagram-v2
  [*] --> new: ingest
  [*] --> stale: ingest, posted more than max_age_days ago
  new --> dead: link returns 404 or 410
  new --> filtered: gate rule fails
  new --> candidate: gate passes
  candidate --> match: fit at or above min_score
  candidate --> weak: fit below min_score
  match --> synced: written to the Sheet as To review
```

A job whose company has no cached facts yet stays `new` and is gated on a later night. A candidate the judge did not score stays a candidate and is retried.

### Data on disk

| Path | What it holds | In git |
| --- | --- | --- |
| `config/config.json`, `config/profile.md`, resume | My settings, career profile and resume | No |
| `config/config.example.json` | A working example to copy | Yes |
| `data/jobs.db` | Tables `jobs`, `companies` (cached facts, refreshed monthly), `outcomes` (reserved) | No |
| `data/inbox/raw/<day>/` | Connector and browser output, saved verbatim | No |
| `data/run/` | The night's plan, notes, board scripts, candidate batches and fit results | No |
| `data/reports/<day>.md` | The morning report | No |
| `data/applications/<id>-<company>/` | `job.md` and the tailored resume for a job in the Sheet | No |

### Nightly run: a Cowork scheduled task (22:40 IST)
v1 used launchd + headless `claude -p`. That failed twice: the first run could not write its files but still reported success, and the 02:17 run had no Indeed connector. Now a Cowork scheduled task, tied to the computer and the connected folder that hold this repo, follows `skills/nightly/SKILL.md`. It has the connectors natively and runs `bin/jha` in the Cowork shell on the Mac. That computer must be awake with the Claude app open at run time. Dates (report names, the day's notes) use `timezone` from the config, because the Cowork shell runs in UTC.

1. `jha plan` -> Indeed searches saved as `search-NN.json` -> `jha hits` (parse + prefilter) -> details for new hits only -> `jha ingest <dir>`.
2. Company job boards: `jha boards` on the Mac at 12:45 -> Part 2 copies `data/boards/boards-<day>.json` -> `jha ingest`. Careers pages -> `jha ingest careers-<day>.json` -> `jha careers-done`.
3. `jha companies-due` -> Indeed company data -> `jha companies-ingest`.
4. `jha gate` -> fit-judge and fit-reviewer subagents in batches of 5 -> `jha fit-ingest`.
5. `jha report` -> `data/reports/<day>.md`. Unscored candidates are retried the next run.

### Sheet (nightly step 9)
The night's matches (best fit first, at most `fit.max_matches_per_night`) are written to the MNC Pipeline tab with Stage "To review"; I move a row to "To apply" or delete it. A company row with an empty Role, or only the company-wide search link, is filled in place (its Stage becomes "To review" only while it is blank or "To apply"); otherwise a new row is added. Role links to the posting, and Notes start with "Job id N." for tailoring. Source is always the job site's own name (Indeed, Naukri, Wellfound, Greenhouse, Lever, Workday, ...); "Career page" is only for jobs read straight off a company's careers site. A Source or Stage value new to the tab is added to its dropdown before the first row is written. Only cells in the plan are written, so columns, formulas and dropdowns stay as they are.

### Resume tailoring (`/job-hunt-agent:review`, optional)
A tailored resume per job in the Sheet: `jha jd <id>` writes the posting, fit gaps and JD to `data/applications/<id>-<company>/job.md`, and the [resume-tailor](https://claude.com/skills) skill turns your resume plus that file into `.tex` and `.pdf` in the same folder. It never invents numbers or skills, asks about anything it is unsure of, and lists the gaps it could not close. Nothing is sent anywhere.

## Match rules (in `config/config.json`)
- Company type (`filters.company_types`, now mnc, indian_product and funded_startup). MNC: foreign HQ with 1000+ employees, or an Indian company that is listed with 5000+. Indian product: India HQ product company that is listed, Series D+ or 1000+ people. Funded startup: product company at Series B or later with 100+ people. IT services and seed/Series A startups are filtered, and so is a company whose type is unknown. Facts come from Indeed plus one funding search per company, refreshed monthly. Companies already in my Sheet are in scope by my call, typed by their Tier. `mnc_overrides` wins; it and `salary_2y_lpa` match names the same way as everything else (case, suffixes like Pvt Ltd, and `company_aliases` ignored).
- Pay: 12 LPA or more at 2 to 3 years. Order of evidence: my own note in `salary_2y_lpa`, then the posted salary, then the Indeed India average for Software Engineer. That average covers all levels, so it can only rule a company out; above the floor the job is marked "salary unverified".
- Indeed rating 3.8+ overall and 3.5+ work-life balance. No ratings means filtered (`require_ratings`).
- Level: titles with Lead, Senior, Sr, Staff, Principal, AVP, III and similar are skipped. The strictest required years (JD, or the card on Naukri) must not exceed my experience; asks marked preferred / nice to have, or under such a heading, are ignored. Experience is computed from `filters.experience_since` to the nearest half year, so it grows on its own. 0-1 year SDE-1 roles are flagged, not dropped.
- Remote roles must not need work authorization in another country (US, UK, Canada, Europe), and "US, Remote" or "Switzerland, Remote" (remote within another country) is filtered. "Remote" alone, or with your country or one of your cities, passes.
- Big tech excluded for now (`exclude_companies`). Up to 10 matches a night at fit 70+.

## Company job boards
Many companies post first, or only, on their own hiring system. List them in `search.ats_boards`:
```json
"ats_boards": [
  { "company": "Rubrik", "ats": "greenhouse", "board": "rubrik" },
  { "company": "Mindtickle", "ats": "lever", "board": "mindtickle" },
  { "company": "NVIDIA", "ats": "workday", "board": "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite" }
]
```
The board token is the part after `boards.greenhouse.io/` or `jobs.lever.co/`; for Workday it is the careers site URL. These APIs are public, but the Cowork shells cannot reach them, so `bin/jha boards` runs on the Mac, started daily at 12:45 by launchd: run `bin/boards-schedule` once in Terminal to set that up. It reads up to 50 matching postings per board with descriptions up to 6,000 characters into `data/boards/boards-<day>.json`, and Part 2 copies that file into the run without it passing through the model. The script makes a rough first cut (engineering title, not senior or intern, one of your places, within `max_age_days`); `ingest` dedupes and the full gate decides. Workday ranks a company's jobs worldwide, so it is searched as "<query> <city>" for each query and city.

## Adapting to your search
The example config is tuned for an engineer with about 2 years of experience looking in Indian cities. Every India-specific rule is a setting:
| Rule | Setting | To turn it off or change it |
| --- | --- | --- |
| Country, cities, remote | `search.country` (ISO-2), `search.cities`, `search.city_aliases`, `search.include_remote` | Your own country and cities |
| Company type (MNC, Indian product, funded startup) | `filters.company_types` | `["any"]` accepts every company type |
| Pay floor in LPA, from Indeed India averages | `filters.salary_floor_lpa`, `filters.salary_2y_lpa` | `0` turns the pay rule off |
| Indeed ratings | `filters.require_ratings`, `rating_overall_min`, `rating_wlb_min` | `false` and `0` |
| Experience | `filters.experience_since`, `filters.min_years` | Your own start month |
| Job sites read in the browser | `web` (Naukri, LinkedIn, Wellfound, Instahyre URLs) | Remove the ones you don't use |
| Sheet tiers | `sheet.tiers` | Your Sheet's Tier dropdown values |

The Indeed connector, the fit judge and the board scripts work for any country. The skills ask Indeed for company data in `search.country`.

## Spike (step 0), 29 Oct 2026
From Cowork: Indeed (`search_jobs`, `get_job_details`, `get_company_data`), Google Sheets and Gmail all work. The Indeed connector has a per-account call limit; when it runs out, the nightly skill reads job details and company facts from Indeed's own pages in the built-in browser instead (Indeed's search page has a bot check, so searches just stop for the night). Indeed short URLs change per call, so dedupe uses company/title/city plus the JD text. Some "Software Engineer II" posts ask 6+ years, so the gate reads the JD, not just the title. From launchd + `claude -p` on the Mac, connectors did not load: hence the Cowork scheduled task.

## Setup
```
git clone https://github.com/<you>/job-hunt-agent.git && cd job-hunt-agent
npm install
cp config/config.example.json config/config.json    # then edit
bin/jha doctor                                       # must print "doctor: clean"
npm test && npm run typecheck
```
Then in Cowork, two scheduled tasks run the search in the cloud workspace, with code and data in a Google Drive folder (`skills/nightly`, "Where it runs"): Part 1 needs only connectors; Part 2 also uses the Mac's built-in browser. To send new code or config to the cloud run, `bin/state app <file>` on the Mac and upload that file to the folder as `jha-app-<date>.tar.gz`; each run takes the newest. Applying: "apply to the To apply rows" (`skills/apply`). Resume tailoring: ask Cowork to "tailor my resume" (`skills/review`). Claude Code also works: `/plugin marketplace add /path/to/job-hunt-agent`.

## Commands
`bin/jha help` lists them.

## Privacy
- `config/` (except `*.example.*`) and `data/` are gitignored: resume, profile, thresholds, salary notes, the database and reports never get committed.
- `redact_terms` replaces employer-internal names and ticket prefixes in the report, Sheet notes and logs.
- The vault is read only by `/job-hunt-agent:profile`, and only the folders in `vault.folders`. The report step only compares file times to say when the profile is stale.

## Roadmap
- v1 (now): scouts, ingest, company cache, gate, fit judge, Sheet writer, morning report, Cowork scheduled task.
- v2: Gmail inbox watcher proposing stage updates. (Company job boards and resume tailoring are in.)
- v3: weekly outcome analyst, interview-prep trigger on invites.
Move on only once v1's matches are good.

## Limits
- Indian MNC detection needs `listed` from the scout; product vs services is left to the salary rule and the fit judge.
- Years parsing reads phrases like "3-5 years" and skips optional asks and company-age phrases it recognizes; an unusual JD layout can still cause a false skip.
- Dice and ZipRecruiter (remote roles open globally) are not wired in v1. Ashby and other hiring systems are not covered by the board scripts yet.
- The 404/410 link check needs internet access from the shell. The Cowork shell has none, so there every link comes back "unknown" and no job is dropped as dead; it works when `bin/jha` runs where the network is open (for example Claude Code on your own machine). Indeed and the company boards list only open jobs, so this matters mostly for the browser sources.
- Board postings older than `max_age_days` are skipped even if still open: Greenhouse and Lever report when a job was first published, not when it was last confirmed open.
- Naukri, LinkedIn, Wellfound and Instahyre block the cloud fetcher, so they run in the built-in browser on the Mac, signed out and read-only. A sign-in wall or CAPTCHA skips that source for the night.

## License
MIT. See [LICENSE](LICENSE).
