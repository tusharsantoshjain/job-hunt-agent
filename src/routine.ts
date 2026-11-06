import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { atsPlan } from './ats.ts';
import { myYears, type Config } from './config.ts';
import { companiesDue } from './companies.ts';
import { getJob, jobsWithStatus } from './db.ts';
import { candidatesFor, ingestFit, type FitResult } from './fit.ts';
import { runGate } from './gate.ts';
import {
  httpLinkCheck,
  ingestPostings,
  parseIndeedDetails,
  parseIndeedSearch,
  prefilter,
  type Hit,
  type LinkCheck,
  type RawPosting,
} from './normalize.ts';
import { normalizeText } from './names.ts';
import { renderReport } from './report.ts';
import { scrub } from './scrub.ts';

// The nightly run is a Cowork scheduled task (skills/nightly): it calls the connectors itself and runs
// these steps through bin/jha. Each step appends one line to the day's notes; `report` renders them.

export const paths = (cfg: Config) => ({
  db: join(cfg.data_dir, 'jobs.db'),
  inbox: join(cfg.data_dir, 'inbox'),
  run: join(cfg.data_dir, 'run'),
  reports: join(cfg.data_dir, 'reports'),
  log: join(cfg.data_dir, 'logs', 'nightly.log'),
  careers: join(cfg.data_dir, 'careers-checked.json'),
  applications: join(cfg.data_dir, 'applications'),
});

/** The run's calendar day (YYYY-MM-DD) in the configured timezone. */
export const runDay = (cfg: Pick<Config, 'timezone'>, now: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone }).format(now);
const notesFile = (cfg: Config, now: Date) => join(paths(cfg).run, `notes-${runDay(cfg, now)}.txt`);
const readJsonOr = <T>(file: string, fallback: T): T =>
  existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;

/** Reads a JSON file the caller insists on; a missing file is an error, not an empty value. */
export function readJsonFile<T>(file: string | undefined): T {
  if (!file || !existsSync(file)) throw new Error(`file not found: ${file ?? '(none)'}`);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** Files in a folder whose names match, sorted, as full paths. */
export function filesIn(dir: string | undefined, pattern: RegExp): string[] {
  if (!dir || !existsSync(dir)) throw new Error(`folder not found: ${dir ?? '(none)'}`);
  return readdirSync(dir)
    .filter((f) => pattern.test(f))
    .sort()
    .map((f) => join(dir, f));
}

function ensureDirs(cfg: Config) {
  const p = paths(cfg);
  for (const dir of [p.inbox, p.run, p.reports, dirname(p.log)]) mkdirSync(dir, { recursive: true });
}

export function note(cfg: Config, line: string, now = new Date()) {
  ensureDirs(cfg);
  appendFileSync(notesFile(cfg, now), `${scrub(cfg, line.replace(/\s+/g, ' ').trim())}\n`);
}

/** Tonight's search list. Careers pages rotate oldest-checked first; `markCareers` records them once fetched. */
export function buildPlan(cfg: Config, now: Date) {
  ensureDirs(cfg);
  const s = cfg.search;
  const searches = s.queries.flatMap((q) => [
    ...s.cities.map((c) => ({ search: q, location: c, country_code: s.country })),
    ...(s.include_remote ? [{ search: q, location: 'remote', country_code: s.country }] : []),
  ]);
  const checked = readJsonOr<Record<string, string>>(paths(cfg).careers, {});
  const careers = Object.entries(s.careers_pages)
    .sort(([a], [b]) => (checked[a] ?? '').localeCompare(checked[b] ?? ''))
    .slice(0, s.careers_pages_per_night)
    .map(([company, url]) => ({ company, url }));
  // Browser sources (Naukri, LinkedIn, Instahyre): one search page per term and city.
  const years = Math.floor(myYears(cfg, now));
  const web = (cfg.web ?? []).flatMap((w) =>
    w.terms.flatMap((t) =>
      s.cities.map((c) => ({
        source: w.source,
        url: w.url
          .replace('{q}', encodeURIComponent(t))
          .replace('{city}', encodeURIComponent(w.cities?.[c] ?? c))
          .replace('{years}', String(years)),
      })),
    ),
  );
  const plan = {
    day: runDay(cfg, now),
    my_years: myYears(cfg, now),
    searches,
    web,
    careers,
    max_age_days: cfg.filters.max_age_days,
  };
  writeFileSync(join(paths(cfg).run, 'plan.json'), JSON.stringify(plan, null, 2));
  writeFileSync(notesFile(cfg, now), '');
  // Moved, not deleted: the Cowork shell on the Mac may not delete files in the connected folder.
  const old = join(paths(cfg).run, 'old', now.toISOString().replace(/[:.]/g, '-'));
  for (const f of readdirSync(paths(cfg).run)) {
    if (!/^(fit-(judged|reviewed)-.*|batch-.*|hits-keep)\.json$/.test(f)) continue;
    mkdirSync(old, { recursive: true });
    renameSync(join(paths(cfg).run, f), join(old, f));
  }
  return plan;
}

export function markCareers(cfg: Config, companies: string[], now = new Date()) {
  const checked = readJsonOr<Record<string, string>>(paths(cfg).careers, {});
  for (const c of companies) checked[c] = now.toISOString();
  writeFileSync(paths(cfg).careers, JSON.stringify(checked, null, 2));
}

/** Parses saved Indeed searches (search-*) and browser hits (web-*) in a folder and keeps those worth a details call. */
export function hitsStep(cfg: Config, db: DatabaseSync, dir: string | undefined, final: boolean) {
  ensureDirs(cfg);
  const searchFiles = filesIn(dir, /^search-.*\.(json|md)$/);
  const webFiles = filesIn(dir, /^web-.*\.json$/);
  const hits = [
    ...searchFiles.flatMap((f) => parseIndeedSearch(readFileSync(f, 'utf8'))),
    ...webFiles.flatMap((f) => readJsonFile<Hit[]>(f)),
  ];
  const { keep, skipped } = prefilter(cfg, db, hits);
  writeFileSync(join(paths(cfg).run, 'hits-keep.json'), JSON.stringify(keep, null, 2));
  if (final)
    note(
      cfg,
      `scout: ${searchFiles.length} Indeed searches, ${webFiles.length} web source files, ${hits.length} hits, ${keep.length} need details`,
    );
  return { hits: hits.length, skipped, keep };
}

/** Stores postings from a folder of saved Indeed details (details-*) or from one JSON postings file. */
export async function ingestStep(
  cfg: Config,
  db: DatabaseSync,
  source: string | undefined,
  linkCheck: LinkCheck = httpLinkCheck,
) {
  let postings: RawPosting[];
  let unparsed = 0;
  if (source && existsSync(source) && statSync(source).isDirectory()) {
    postings = [];
    for (const f of filesIn(source, /^details-.*\.(json|md)$/)) {
      const posting = parseIndeedDetails(readFileSync(f, 'utf8'));
      if (posting) postings.push(posting);
      else unparsed++;
    }
  } else postings = readJsonFile<RawPosting[]>(source);
  const r = await ingestPostings(cfg, db, postings, linkCheck);
  note(
    cfg,
    `ingest ${source?.split('/').at(-1)}: ${r.added} new, ${r.duplicate} duplicate, ${r.stale} stale, ${r.dead} dead, ${r.invalid + unparsed} unreadable`,
  );
  return { ...r, unparsed };
}

/** Companies of new jobs and of tonight's kept hits that need a (re)check. */
export function companiesDueStep(cfg: Config, db: DatabaseSync) {
  const kept = readJsonOr<{ company: string }[]>(join(paths(cfg).run, 'hits-keep.json'), []);
  return companiesDue(cfg, db, [...jobsWithStatus(db, 'new').map((j) => j.company), ...kept.map((h) => h.company)]);
}

export const statusCounts = (db: DatabaseSync) =>
  db.prepare('SELECT status, COUNT(*) n FROM jobs GROUP BY status ORDER BY n DESC').all();

/** Setup problems that would make a run fail or mislead; empty when ready. */
export function doctorIssues(cfg: Config): string[] {
  const issues = [
    !existsSync(cfg.profile_path) && `missing ${cfg.profile_path}: run /job-hunt-agent:profile`,
    existsSync(cfg.profile_path) && profileStale(cfg) && 'career profile is older than vault notes',
    cfg.sheet.spreadsheet_id === 'your-sheet-id' && 'sheet.spreadsheet_id is still the example value',
    Number(process.versions.node.split('.')[0]) < 22 && `node ${process.versions.node} is too old (need 22.18+)`,
  ];
  return issues.filter((i): i is string => typeof i === 'string');
}

/** Writes one browser script per company job board to data/run/ats-NN.js; the nightly skill runs each on its page. */
export function atsStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  ensureDirs(cfg);
  return atsPlan(cfg, db, now).map(({ script, ...board }, i) => {
    const scriptFile = join(paths(cfg).run, `ats-${String(i + 1).padStart(2, '0')}.js`);
    writeFileSync(scriptFile, script);
    return { ...board, scriptFile };
  });
}

/** Writes a job's posting, fit gaps and JD to data/applications/<id>-<company>/job.md, the input for resume tailoring. */
export function jdStep(cfg: Config, db: DatabaseSync, jobId: number) {
  const job = getJob(db, jobId);
  if (!job) throw new Error(`no job ${jobId}`);
  const dir = join(paths(cfg).applications, `${job.id}-${normalizeText(job.company).replace(/ /g, '-')}`);
  mkdirSync(dir, { recursive: true });
  const gaps = job.fit_json ? (JSON.parse(job.fit_json) as FitResult).gaps : [];
  const file = join(dir, 'job.md');
  writeFileSync(
    file,
    [
      `# ${job.title} at ${job.company}`,
      '',
      `- Location: ${job.location}`,
      `- Posting: ${job.url}`,
      ...(job.fit_score !== null ? [`- Fit ${job.fit_score}; gaps: ${gaps.join('; ') || 'none named'}`] : []),
      '',
      '## Job description',
      '',
      job.jd_text,
      '',
    ].join('\n'),
  );
  return { dir, file };
}

/** Gate over new jobs, then write candidates.json for the judge. */
export function gateStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  ensureDirs(cfg);
  const g = runGate(cfg, db, now);
  const filtered = Object.entries(g.filtered)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} ${k}`)
    .join('; ');
  note(
    cfg,
    `gate: ${g.candidates} candidates${g.waiting ? `, ${g.waiting} waiting for company data` : ''}${filtered ? `; filtered: ${filtered}` : ''}`,
    now,
  );
  const cands = candidatesFor(cfg, db);
  writeFileSync(join(paths(cfg).run, 'candidates.json'), JSON.stringify(cands, null, 2));
  return { ...g, candidatesFile: join(paths(cfg).run, 'candidates.json'), toJudge: cands.length };
}

/** Reads every data/run/fit-reviewed-*.json written by the judge step. */
export function fitStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  const run = paths(cfg).run;
  const results: FitResult[] = [];
  const bad: string[] = [];
  for (const f of readdirSync(run).filter((x) => /^fit-reviewed-.*\.json$/.test(x))) {
    try {
      results.push(...(JSON.parse(readFileSync(join(run, f), 'utf8')) as FitResult[]));
    } catch (e) {
      bad.push(`${f}: ${(e as Error).message}`);
    }
  }
  const r = ingestFit(cfg, db, results, now);
  const left = candidatesFor(cfg, db).length;
  note(
    cfg,
    `fit: ${r.match} matches, ${r.weak} weak${r.rejected.length ? `, ${r.rejected.length} results rejected (${r.rejected.slice(0, 3).join(', ')})` : ''}${bad.length ? `, unreadable: ${bad.join('; ')}` : ''}${left ? `; ${left} candidate(s) not scored, retried next run` : ''}`,
    now,
  );
  return { ...r, unreadable: bad, unscored: left };
}

/** Newest note in the configured vault folders vs the profile: mtimes only, the vault is not read. */
export function profileStale(cfg: Config): boolean {
  if (!existsSync(cfg.profile_path)) return true;
  const prof = statSync(cfg.profile_path).mtimeMs;
  const newer = (dir: string): boolean => {
    if (!existsSync(dir)) return false;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = join(dir, e.name);
      if (e.isDirectory() ? newer(p) : e.name.endsWith('.md') && statSync(p).mtimeMs > prof) return true;
    }
    return false;
  };
  return cfg.vault.folders.some((f) => newer(join(cfg.vault.root, f)));
}

export function reportStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  ensureDirs(cfg);
  const f = notesFile(cfg, now);
  const lines = existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : [];
  if (profileStale(cfg)) lines.push('career profile is older than your vault notes: run the profile skill');
  const report = renderReport(cfg, db, runDay(cfg, now), { lines });
  const file = join(paths(cfg).reports, `${runDay(cfg, now)}.md`);
  writeFileSync(file, report);
  appendFileSync(paths(cfg).log, `${now.toISOString()} run\n${lines.map((l) => `  ${l}`).join('\n')}\n`);
  return { file, report };
}

/** Removes the old launchd job from v1. Run on the Mac itself: the Cowork shell cannot reach launchd. */
export function uninstallNightly(): string {
  const file = join(homedir(), 'Library', 'LaunchAgents', 'com.job-hunt-agent.nightly.plist');
  if (!existsSync(file)) return 'not installed';
  spawnSync('launchctl', ['bootout', `gui/${String(process.getuid?.() ?? 501)}`, file]);
  rmSync(file);
  return 'launchd job removed';
}
