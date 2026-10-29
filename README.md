# job-hunt-agent

A Claude Code plugin with a small TypeScript core that runs a job search every night: it finds postings, filters them with plain rules, scores fit with two LLM reviewers, and leaves a short morning report. I approve or reject each match; approved ones land in my Google Sheet. It never applies, signs in or contacts anyone.

## How it fits together

Components share one SQLite file (`data/jobs.db`). Plain code does everything that can be tested; Claude does only what needs a connector or judgement.

| Part | Kind | Where |
| --- | --- | --- |
| Scouts (Indeed, careers pages) | Claude, connector calls | `skills/scout` |
| Prefilter, normalizer (dedupe by company/title/city and by JD text, 30-day cutoff, 404/410 link check) | code | `src/normalize.ts` |
| Company cache (MNC flag, ratings, salary, refreshed monthly) | code | `src/companies.ts` |
| Filter gate (MNC, level, years, location, remote work authorization, salary, ratings) | code | `src/gate.ts` |
| Fit judge + second reviewer | subagents | `agents/fit-judge.md`, `agents/fit-reviewer.md`, `skills/judge` |
| Fit ingest, decisions | code | `src/fit.ts` |
| Morning report | code | `src/report.ts` -> `data/reports/<day>.md` |
| Review and Sheet sync | Claude + code planner | `skills/review`, `src/sheet.ts` |
| Nightly run, launchd | code | `src/routine.ts` |
| Career profile from resume and vault | Claude | `skills/profile` -> `config/profile.md` |

The TypeScript core cannot call claude.ai connectors (same limit as personal-ai). So connector skills write JSON into `data/` and call `bin/jha` to process it; the core never trusts that JSON without validating it.

### Nightly run (`bin/jha nightly`, 02:17 via launchd)
1. Writes `data/run/plan.json` (queries x cities + remote, careers pages due tonight).
2. `claude -p /job-hunt-agent:scout`: Indeed searches, `jha prefilter`, details for new hits only, `jha ingest`, company facts for uncached companies, `jha companies-ingest`.
3. Gate over new jobs. A job whose company has no data yet waits for the next night.
4. `claude -p /job-hunt-agent:judge`: fit-judge scores batches of 5, fit-reviewer checks each and its score is final.
5. Report and a macOS notification. Unscored candidates are retried the next night.

### Morning (`/job-hunt-agent:review`)
Approve or reject each match with an optional reason (stored in `decisions`). Approved jobs are written to the MNC Pipeline tab: a company row with an empty Role is filled in place, otherwise a new row is added. Role links to the posting; Stage starts at "To apply". Only cells in the plan are written, so columns, formulas and dropdowns stay as they are.

## Match rules (in `config/config.json`)
- MNC: foreign HQ with 1000+ employees, or an Indian company that is listed with 5000+. Companies already in my Sheet count as MNC by my call. `mnc_overrides` wins.
- Pay: 12 LPA or more at 2 to 3 years. Order of evidence: my own note in `salary_2y_lpa`, then the posted salary, then the Indeed India average for Software Engineer. That average covers all levels, so it can only rule a company out; above the floor the job is marked "salary unverified".
- Indeed rating 3.8+ overall and 3.5+ work-life balance. No ratings means filtered (`require_ratings`).
- Level: titles with Lead, Senior, Sr, Staff, Principal, AVP, III and similar are skipped; the strictest years requirement in the JD must be 4 or less.
- Remote roles must not need US (or other non-India) work authorization.
- Big tech excluded for now (`exclude_companies`). Up to 10 matches a night at fit 70+.

## Spike (step 0), 29 Oct 2026
Checked from Cowork against the same claude.ai account:

| Connector | Result |
| --- | --- |
| Indeed `search_jobs`, `get_job_details`, `get_company_data` | Works. JD text, posted date, India ratings and an all-levels average salary come back. Search URLs are short links that change per call, so dedupe does not use the URL. Some "Software Engineer II" posts ask 6+ years: the gate reads the JD, not just the title. |
| Google Sheets `get_values`, `get_spreadsheet` | Works on `switch_plan_16_weeks`. Header is on row 4, data from row 5, dropdowns on Tier, Source and Stage. |
| Gmail `search_threads` | Works (for the v2 inbox watcher). |

personal-ai's routines already call claude.ai connectors from headless `claude -p`, so the nightly run uses the same pattern. Run `/job-hunt-agent:spike` once in Claude Code on the Mac to confirm the tool names there (`mcp__claude_ai_Indeed__*`).

Fallbacks if a connector is missing in Claude Code: Sheets and Gmail through their REST APIs with an OAuth token in `config/` (gitignored); jobs through WebSearch on Naukri, Instahyre and LinkedIn.

## Setup
```
cd ~/Developer/job-hunt-agent
npm install
cp config/config.example.json config/config.json    # then edit
bin/jha doctor                                       # must print "doctor: clean"
npm test && npm run typecheck
claude --plugin-dir . "/job-hunt-agent:spike"
bin/jha nightly                                      # first run by hand
bin/jha install                                      # nightly launchd job
```
Interactive use: `/plugin marketplace add ~/Developer/job-hunt-agent`, then install `job-hunt-agent`.

## Commands
`bin/jha help` lists them: `nightly`, `prefilter`, `ingest`, `companies-due`, `companies-ingest`, `gate`, `pending`, `decide`, `sheet-plan`, `sheet-ack`, `status`, `doctor`, `install`, `uninstall`.

## Privacy
- `config/` (except `*.example.*`) and `data/` are gitignored: resume, profile, thresholds, salary notes, the database and reports never get committed.
- `redact_terms` replaces employer-internal names and ticket prefixes in the report, Sheet notes and logs.
- The vault is read only by `/job-hunt-agent:profile`, and only the folders in `vault.folders`. The nightly run only compares file times to say when the profile is stale.

## Roadmap
- v1 (now): scouts, normalizer, company cache, gate, fit judge, Sheet writer, morning report, launchd.
- v2: past decisions as examples for the fit judge, resume-tailor for approved matches, Gmail inbox watcher proposing stage updates.
- v3: weekly outcome analyst, interview-prep trigger on invites.
Move on only once v1's matches are good.

## Limits
- Indian MNC detection needs `listed` from the scout; product vs services is left to the salary rule and the fit judge.
- Years parsing reads phrases like "3-5 years"; an unrelated "for 5 years we have..." can cause a false skip.
- Dice and ZipRecruiter (remote roles open globally) are not wired in v1.
