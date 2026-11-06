# job-hunt-agent

A Claude Code plugin with a small TypeScript core that runs a job search every night: it finds postings, filters them with plain rules, scores fit with two LLM reviewers, and leaves a short morning report. I approve or reject each match; approved ones land in my Google Sheet. It never applies, signs in or contacts anyone.

## How it fits together

Components share one SQLite file (`data/jobs.db`). Plain code does everything that can be tested; Claude does only what needs a connector or judgement.

| Part | Kind | Where |
| --- | --- | --- |
| Scouts (Indeed connector; Naukri, LinkedIn Jobs, Wellfound, Instahyre and careers pages in the built-in browser) | Claude; raw output saved and parsed by code | `skills/nightly`, `src/normalize.ts` |
| Company job boards (Greenhouse, Lever, Workday public APIs) | code writes a script per board; Claude runs it in the built-in browser | `src/ats.ts`, `src/boards.ts` |
| Prefilter, normalizer (dedupe by company/title/city and by JD text, 30-day cutoff, 404/410 link check) | code | `src/normalize.ts` |
| Company cache (MNC flag, ratings, salary, refreshed monthly) | code | `src/companies.ts` |
| Filter gate (MNC, level, years, location, remote work authorization, salary, ratings) | code | `src/gate.ts` |
| Fit judge + second reviewer | subagents | `agents/fit-judge.md`, `agents/fit-reviewer.md`, `skills/nightly` step 7 |
| Fit ingest, decisions | code | `src/fit.ts` |
| Morning report | code | `src/report.ts` -> `data/reports/<day>.md` |
| Review and Sheet sync | Claude + code planner | `skills/review`, `src/sheet.ts` |
| Resume tailoring for approved jobs (optional) | the resume-tailor skill, fed by `jha jd` | `skills/review`, `src/routine.ts` |
| Run steps (plan, gate, fit ingest, report) | code | `src/routine.ts` |
| Career profile from resume and vault | Claude | `skills/profile` -> `config/profile.md` |

The TypeScript core cannot call claude.ai connectors. Claude fetches, saves the connector output verbatim under `data/inbox/raw/<day>/`, and `bin/jha` parses, filters and stores it. The core validates everything it reads.

### Nightly run: a Cowork scheduled task (22:40 IST)
v1 used launchd + headless `claude -p`. That failed twice: the first run could not write its files but still reported success, and the 02:17 run had no Indeed connector. Now a Cowork scheduled task, tied to the computer and the connected folder that hold this repo, follows `skills/nightly/SKILL.md`. It has the connectors natively and runs `bin/jha` in the Cowork shell on the Mac. That computer must be awake with the Claude app open at run time. Dates (report names, the day's notes) use `timezone` from the config, because the Cowork shell runs in UTC.

1. `jha plan` -> Indeed searches saved as `search-NN.json` -> `jha hits` (parse + prefilter) -> details for new hits only -> `jha ingest <dir>`.
2. Company job boards: `jha ats` -> each script run on its board page -> `jha ingest ats-NN.json`. Careers pages -> `jha ingest careers-<day>.json` -> `jha careers-done`.
3. `jha companies-due` -> Indeed company data -> `jha companies-ingest`.
4. `jha gate` -> fit-judge and fit-reviewer subagents in batches of 5 -> `jha fit-ingest`.
5. `jha report` -> `data/reports/<day>.md`. Unscored candidates are retried the next run.

### Morning (`/job-hunt-agent:review`)
Approve or reject each match with an optional reason (stored in `decisions`). Approved jobs are written to the MNC Pipeline tab: a company row with an empty Role is filled in place, otherwise a new row is added. Role links to the posting; Stage starts at "To apply". Source is always the job site's own name (Indeed, Naukri, Wellfound, Greenhouse, Lever, Workday, ...); "Career page" is only for jobs read straight off a company's careers site. A site new to the Sheet is added to the Source dropdown before its first row is written. Only cells in the plan are written, so columns, formulas and dropdowns stay as they are.

Then, optionally, a tailored resume per approved job: `jha jd <id>` writes the posting, fit gaps and JD to `data/applications/<id>-<company>/job.md`, and the [resume-tailor](https://claude.com/skills) skill turns your resume plus that file into `.tex` and `.pdf` in the same folder. It never invents numbers or skills, asks about anything it is unsure of, and lists the gaps it could not close. Nothing is sent anywhere.

## Match rules (in `config/config.json`)
- Company type (`filters.company_types`, now mnc, indian_product and funded_startup). MNC: foreign HQ with 1000+ employees, or an Indian company that is listed with 5000+. Indian product: India HQ product company that is listed, Series D+ or 1000+ people. Funded startup: product company at Series B or later with 100+ people. IT services and seed/Series A startups are filtered, and so is a company whose type is unknown. Facts come from Indeed plus one funding search per company, refreshed monthly. Companies already in my Sheet are in scope by my call, typed by their Tier. `mnc_overrides` wins; it and `salary_2y_lpa` match names the same way as everything else (case, suffixes like Pvt Ltd, and `company_aliases` ignored).
- Pay: 12 LPA or more at 2 to 3 years. Order of evidence: my own note in `salary_2y_lpa`, then the posted salary, then the Indeed India average for Software Engineer. That average covers all levels, so it can only rule a company out; above the floor the job is marked "salary unverified".
- Indeed rating 3.8+ overall and 3.5+ work-life balance. No ratings means filtered (`require_ratings`).
- Level: titles with Lead, Senior, Sr, Staff, Principal, AVP, III and similar are skipped. The strictest required years (JD, or the card on Naukri) must not exceed my experience; asks marked preferred / nice to have, or under such a heading, are ignored. Experience is computed from `filters.experience_since` to the nearest half year, so it grows on its own. 0-1 year SDE-1 roles are flagged, not dropped.
- Remote roles must not need US (or other non-India) work authorization, and "US, Remote" or "Switzerland, Remote" (remote within another country) is filtered. "Remote" alone, or with your country or one of your cities, passes.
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
The board token is the part after `boards.greenhouse.io/` or `jobs.lever.co/`; for Workday it is the careers site URL. These APIs are public but the Cowork shell's network cannot reach them, so `jha ats` writes one small script per board and the nightly skill runs it in the built-in browser on that board's page. The script makes a rough first cut (engineering title, not senior or intern, one of your places, within `max_age_days`, not stored before) and returns at most 5 new postings per board per night, so its output stays small. Everything it returns still goes through `ingest` and the full gate. Workday ranks a company's jobs worldwide, so it is searched as "<query> <city>" for each query and city.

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
From Cowork: Indeed (`search_jobs`, `get_job_details`, `get_company_data`), Google Sheets and Gmail all work. Indeed short URLs change per call, so dedupe uses company/title/city plus the JD text. Some "Software Engineer II" posts ask 6+ years, so the gate reads the JD, not just the title. From launchd + `claude -p` on the Mac, connectors did not load: hence the Cowork scheduled task.

## Setup
```
git clone https://github.com/<you>/job-hunt-agent.git && cd job-hunt-agent
npm install
cp config/config.example.json config/config.json    # then edit
bin/jha doctor                                       # must print "doctor: clean"
npm test && npm run typecheck
```
Then in Cowork: connect the folder that contains the repo and create a scheduled task that requires this computer, with the prompt "Run the job-hunt-agent nightly skill" (it reads `skills/nightly/SKILL.md`). Morning review: ask Cowork to "review job matches" (`skills/review`). Claude Code also works: `/plugin marketplace add /path/to/job-hunt-agent`.

## Commands
`bin/jha help` lists them. `bin/jha uninstall` removes the launchd job left by v1, if you ran that version.

## Privacy
- `config/` (except `*.example.*`) and `data/` are gitignored: resume, profile, thresholds, salary notes, the database and reports never get committed.
- `redact_terms` replaces employer-internal names and ticket prefixes in the report, Sheet notes and logs.
- The vault is read only by `/job-hunt-agent:profile`, and only the folders in `vault.folders`. The report step only compares file times to say when the profile is stale.

## Roadmap
- v1 (now): scouts, normalizer, company cache, gate, fit judge, Sheet writer, morning report, Cowork scheduled task.
- v2: past decisions as examples for the fit judge, Gmail inbox watcher proposing stage updates. (Company job boards and resume tailoring for approved matches are in.)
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
