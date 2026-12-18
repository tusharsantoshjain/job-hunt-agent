import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readBoards } from './ats.ts';
import { DAY_MS, myYears, type Config } from './config.ts';
import { companiesDue } from './companies.ts';
import { getJob, jobsWithStatus, type JobRow, type JobStatus } from './db.ts';
import { profileStale } from './doctor.ts';
import { ensureDirs, filesIn, nightDay, note, notesFile, paths, readJsonFile, readJsonOr, runDay } from './files.ts';
import { candidatesFor, ingestFit, type FitResult } from './fit.ts';
import { runGate } from './gate.ts';
import { ingestSalaries, type PayBand } from './salary.ts';
import {
  httpLinkCheck,
  ingestPostings,
  markDeadLinks,
  prefilter,
  type Hit,
  type LinkStatus,
  type RawPosting,
} from './ingest.ts';
import { parseIndeedDetails, parseIndeedSearch } from './indeed.ts';
import { normalizeText } from './names.ts';
import { renderReport } from './report.ts';

// The nightly run is a Cowork scheduled task (skills/nightly): it calls the connectors itself and runs
// these steps through bin/jha. Each step appends one line to the day's notes; `report` renders them.

/** Tonight's search list. Careers pages rotate oldest-checked first; `markCareers` records them once fetched. */
export function buildPlan(cfg: Config, now: Date) {
  ensureDirs(cfg);
  const search = cfg.search;
  const searches = search.queries.flatMap((query) => [
    ...search.cities.map((city) => ({ search: query, location: city, country_code: search.country })),
    ...(search.include_remote ? [{ search: query, location: 'remote', country_code: search.country }] : []),
  ]);
  const checked = readJsonOr<Record<string, string>>(paths(cfg).careers, {});
  const careers = Object.entries(search.careers_pages)
    .sort(([companyA], [companyB]) => (checked[companyA] ?? '').localeCompare(checked[companyB] ?? ''))
    .slice(0, search.careers_pages_per_night)
    .map(([company, url]) => ({ company, url }));
  // Browser sources (Naukri, LinkedIn, Instahyre): one search page per term and city.
  const years = Math.floor(myYears(cfg, now));
  const web = (cfg.web ?? []).flatMap((site) =>
    site.terms.flatMap((term) =>
      search.cities.map((city) => ({
        source: site.source,
        url: site.url
          .replaceAll('{q}', encodeURIComponent(term))
          .replaceAll('{city}', encodeURIComponent(site.cities?.[city] ?? city))
          .replaceAll('{years}', String(years)),
      })),
    ),
  );
  // Two cities can share one page (Cutshort lists Gurugram and Noida together): read it once.
  const webPages = web.filter((page, index) => web.findIndex((other) => other.url === page.url) === index);
  const day = runDay(cfg, now);
  const notesSoFar = join(paths(cfg).run, `notes-${day}.txt`);
  const plan = {
    day,
    planned_at: now.toISOString(),
    // The day's notes before this run, so the run log holds only this run's lines.
    notes_start: existsSync(notesSoFar) ? readFileSync(notesSoFar, 'utf8').split('\n').filter(Boolean).length : 0,
    my_years: myYears(cfg, now),
    searches,
    web: webPages,
    careers,
    max_age_days: cfg.filters.max_age_days,
  };
  const runDir = paths(cfg).run;
  writeFileSync(join(runDir, 'plan.json'), JSON.stringify(plan, null, 2));
  // Moved, not deleted: the Cowork shell on the Mac may not delete files in the connected folder.
  const archive = join(runDir, 'old', now.toISOString().replace(/[:.]/g, '-'));
  for (const name of readdirSync(runDir)) {
    if (!/^(fit-(judged|reviewed)-.*|batch-.*|hits-keep)\.json$/.test(name)) continue;
    mkdirSync(archive, { recursive: true });
    renameSync(join(runDir, name), join(archive, name));
  }
  return plan;
}

/**
 * Copies the database to data/backups/jobs-<day>.db before the night changes it; once a day, an existing copy is kept.
 * Old copies are not pruned (the Cowork shell cannot delete files); each is a few hundred KB.
 */
export function backupDb(cfg: Config, db: DatabaseSync, day: string): string {
  mkdirSync(paths(cfg).backups, { recursive: true });
  const file = join(paths(cfg).backups, `jobs-${day}.db`);
  if (!existsSync(file)) db.prepare('VACUUM INTO ?').run(file);
  return file;
}

export function markCareers(cfg: Config, companies: string[], now = new Date()) {
  const checked = readJsonOr<Record<string, string>>(paths(cfg).careers, {});
  for (const company of companies) checked[company] = now.toISOString();
  writeFileSync(paths(cfg).careers, JSON.stringify(checked, null, 2));
}

/** Parses saved Indeed searches (search-*) and browser hits (web-*) in a folder and keeps those worth a details call. */
export function hitsStep(cfg: Config, db: DatabaseSync, dir: string | undefined, final: boolean) {
  ensureDirs(cfg);
  const searchFiles = filesIn(dir, /^search-.*\.(json|md)$/);
  const webFiles = filesIn(dir, /^web-.*\.json$/);
  const hits = [
    ...searchFiles.flatMap((file) => parseIndeedSearch(readFileSync(file, 'utf8'))),
    ...webFiles.flatMap((file) => readJsonFile<Hit[]>(file)),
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

/** Stores postings from a folder of saved Indeed details (details-*) or one JSON postings file, then checks links. */
export async function ingestStep(
  cfg: Config,
  db: DatabaseSync,
  source: string | undefined,
  linkCheck: (url: string) => Promise<LinkStatus> = httpLinkCheck,
) {
  let postings: RawPosting[];
  let unparsed = 0;
  if (source && existsSync(source) && statSync(source).isDirectory()) {
    postings = [];
    for (const file of filesIn(source, /^details-.*\.(json|md)$/)) {
      const posting = parseIndeedDetails(readFileSync(file, 'utf8'));
      if (posting) postings.push(posting);
      else unparsed++;
    }
  } else postings = readJsonFile<RawPosting[]>(source);
  const report = ingestPostings(cfg, db, postings);
  const dead = await markDeadLinks(db, linkCheck);
  const counts = [
    `${report.added} new`,
    `${report.duplicate} duplicate`,
    `${report.stale} stale`,
    `${dead} dead`,
    `${report.invalid + unparsed} unreadable`,
  ];
  note(cfg, `ingest ${source?.split('/').at(-1)}: ${counts.join(', ')}`);
  return { ...report, dead, unparsed };
}

// Each company is one connector call (plus searches) in the night's context; past this many the run can run out of room.
const COMPANIES_PER_NIGHT = 25;

/**
 * Companies that need a (re)check, at most COMPANIES_PER_NIGHT: those of jobs already stored (waiting at the gate)
 * first, then those of tonight's kept hits. The rest come the next night.
 */
export function companiesDueStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  const kept = readJsonOr<{ company: string }[]>(join(paths(cfg).run, 'hits-keep.json'), []);
  const names = [...jobsWithStatus(db, 'new').map((job) => job.company), ...kept.map((hit) => hit.company)];
  const due = companiesDue(cfg, db, names, now);
  if (due.length > COMPANIES_PER_NIGHT)
    note(cfg, `companies: ${due.length - COMPANIES_PER_NIGHT} more due, checked next night`, now);
  return due.slice(0, COMPANIES_PER_NIGHT);
}

export type SyncedJob = Pick<JobRow, 'id' | 'fit_score' | 'company' | 'title' | 'url'>;

/** Jobs written to the Sheet in the last `days` days, best first: the list to pick resume tailoring from. */
export const recentlySynced = (db: DatabaseSync, days: number, now = new Date()): SyncedJob[] =>
  db
    .prepare(
      "SELECT id, fit_score, company, title, url FROM jobs WHERE status = 'synced' AND updated_at >= ? ORDER BY fit_score DESC, id",
    )
    .all(new Date(now.getTime() - days * DAY_MS).toISOString()) as unknown as SyncedJob[];

export const statusCounts = (db: DatabaseSync) =>
  db.prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status ORDER BY count DESC').all() as unknown as {
    status: JobStatus;
    count: number;
  }[];

/** Reads every company job board into data/boards/boards-<day>.json. Runs on the Mac, where the board APIs answer. */
export async function boardsStep(cfg: Config, now = new Date()) {
  const { postings, errors } = await readBoards(cfg, now);
  const dir = join(cfg.data_dir, 'boards');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `boards-${runDay(cfg, now)}.json`);
  writeFileSync(file, JSON.stringify(postings));
  return { at: now.toISOString(), file, postings: postings.length, errors };
}

/** Writes a job's posting, fit gaps and JD to data/applications/<id>-<company>/job.md, the input for resume tailoring. */
export function jdStep(cfg: Config, db: DatabaseSync, jobId: number) {
  const job = getJob(db, jobId);
  if (!job) throw new Error(`no job ${jobId}`);
  const dir = join(paths(cfg).applications, `${job.id}-${normalizeText(job.company).replace(/ /g, '-')}`);
  mkdirSync(dir, { recursive: true });
  const fit = job.fit_json ? (JSON.parse(job.fit_json) as FitResult) : null;
  const gaps = fit?.gaps ?? [];
  const file = join(dir, 'job.md');
  writeFileSync(
    file,
    [
      `# ${job.title} at ${job.company}`,
      '',
      `- Location: ${job.location}`,
      `- Posting: ${job.url}`,
      ...(job.fit_score !== null ? [`- Fit ${job.fit_score}; gaps: ${gaps.join('; ') || 'none named'}`] : []),
      ...(fit?.leadWith?.length ? [`- Lead with: ${fit.leadWith.join('; ')}`] : []),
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
  const gate = runGate(cfg, db, now);
  const filtered = Object.entries(gate.filtered)
    .sort(([, countA], [, countB]) => countB - countA)
    .map(([reason, count]) => `${count} ${reason}`)
    .join('; ');
  const summary = [`gate: ${gate.candidates} candidates`];
  if (gate.waiting) summary.push(`${gate.waiting} waiting for company data`);
  note(cfg, summary.join(', ') + (filtered ? `; filtered: ${filtered}` : ''), now);
  const candidates = candidatesFor(cfg, db);
  const candidatesFile = join(paths(cfg).run, 'candidates.json');
  writeFileSync(candidatesFile, JSON.stringify(candidates, null, 2));
  return { ...gate, candidatesFile, toJudge: candidates.length };
}

/**
 * Applies looked-up pay bands (a JSON array of PayBand, or none), settles the candidates waiting for pay and rewrites
 * candidates.json for the judge. `restNotFound`: companies not looked up count as not found (see ingestSalaries).
 */
export function salaryStep(
  cfg: Config,
  db: DatabaseSync,
  file: string | undefined,
  restNotFound: boolean,
  now = new Date(),
) {
  const bands = file ? readJsonFile<PayBand[]>(file) : [];
  const result = ingestSalaries(cfg, db, bands, restNotFound, now);
  const counts = [`${result.verified} verified`, `${result.filtered} under the floor`, `${result.notFound} not found`];
  if (result.waiting) counts.push(`${result.waiting} waiting for a lookup`);
  if (result.invalid) counts.push(`${result.invalid} unreadable`);
  note(cfg, `salary: ${counts.join(', ')}`, now);
  const candidates = candidatesFor(cfg, db);
  const candidatesFile = join(paths(cfg).run, 'candidates.json');
  writeFileSync(candidatesFile, JSON.stringify(candidates, null, 2));
  return { ...result, candidatesFile, toJudge: candidates.length };
}

/** Reads every data/run/fit-reviewed-*.json written by the judge step. */
export function fitStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  const runDir = paths(cfg).run;
  const results: FitResult[] = [];
  const unreadable: string[] = [];
  for (const name of readdirSync(runDir).filter((file) => /^fit-reviewed-.*\.json$/.test(file))) {
    try {
      results.push(...(JSON.parse(readFileSync(join(runDir, name), 'utf8')) as FitResult[]));
    } catch (error) {
      unreadable.push(`${name}: ${(error as Error).message}`);
    }
  }
  const report = ingestFit(cfg, db, results, now);
  const unscored = candidatesFor(cfg, db).length;
  const summary = [`fit: ${report.match} matches`, `${report.weak} weak`];
  if (report.rejected.length)
    summary.push(`${report.rejected.length} results rejected (${report.rejected.slice(0, 3).join(', ')})`);
  if (unreadable.length) summary.push(`unreadable: ${unreadable.join('; ')}`);
  const unscoredNote = unscored ? `; ${unscored} candidate(s) not scored, retried next run` : '';
  note(cfg, summary.join(', ') + unscoredNote, now);
  return { ...report, unreadable, unscored };
}

/** Tab that gets one row per run: day, part, start and finish time, and what the run did. */
export const RUN_LOG_TAB = 'Run log';

/** This run's row for the Run log tab: its notes since `plan` (what each step found, dropped and skipped). */
export function runLogStep(cfg: Config, part: string, now = new Date()) {
  const plan = readJsonOr<{ day?: string; planned_at?: string; notes_start?: number }>(
    join(paths(cfg).run, 'plan.json'),
    {},
  );
  const notes = notesFile(cfg, now);
  const lines = existsSync(notes) ? readFileSync(notes, 'utf8').split('\n').filter(Boolean) : [];
  const time = (iso: string | undefined) =>
    iso
      ? new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: cfg.timezone }).format(
          new Date(iso),
        )
      : '';
  return {
    range: `'${RUN_LOG_TAB}'!A:E`,
    values: [
      [
        nightDay(cfg, now),
        part,
        time(plan.planned_at),
        time(now.toISOString()),
        lines.slice(plan.notes_start ?? 0).join(' | '),
      ],
    ],
  };
}

export function reportStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  ensureDirs(cfg);
  const notes = notesFile(cfg, now);
  const lines = existsSync(notes) ? readFileSync(notes, 'utf8').split('\n').filter(Boolean) : [];
  if (profileStale(cfg)) lines.push('career profile is older than your vault notes: run the profile skill');
  const day = nightDay(cfg, now);
  const report = renderReport(cfg, db, day, { lines });
  const file = join(paths(cfg).reports, `${day}.md`);
  writeFileSync(file, report);
  appendFileSync(paths(cfg).log, `${now.toISOString()} run\n${lines.map((line) => `  ${line}`).join('\n')}\n`);
  return { file, report };
}
