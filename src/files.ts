import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.ts';
import { scrub } from './scrub.ts';

// Where the run keeps its files, and the day's notes: each step appends one line, and `report` renders them.

export const paths = (cfg: Config) => ({
  db: join(cfg.data_dir, 'jobs.db'),
  inbox: join(cfg.data_dir, 'inbox'),
  run: join(cfg.data_dir, 'run'),
  reports: join(cfg.data_dir, 'reports'),
  log: join(cfg.data_dir, 'logs', 'nightly.log'),
  careers: join(cfg.data_dir, 'careers-checked.json'),
  applications: join(cfg.data_dir, 'applications'),
  backups: join(cfg.data_dir, 'backups'),
});

export function ensureDirs(cfg: Config) {
  const dirs = paths(cfg);
  for (const dir of [dirs.inbox, dirs.run, dirs.reports, dirname(dirs.log)]) mkdirSync(dir, { recursive: true });
}

/** Reads a JSON file the caller insists on; a missing file is an error, not an empty value. */
export function readJsonFile<T>(file: string | undefined): T {
  if (!file || !existsSync(file)) throw new Error(`file not found: ${file ?? '(none)'}`);
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** Reads an optional JSON file; a missing file gives the fallback. */
export const readJsonOr = <T>(file: string, fallback: T): T =>
  existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : fallback;

/** Files in a folder whose names match, sorted, as full paths. */
export function filesIn(dir: string | undefined, pattern: RegExp): string[] {
  if (!dir || !existsSync(dir)) throw new Error(`folder not found: ${dir ?? '(none)'}`);
  return readdirSync(dir)
    .filter((name) => pattern.test(name))
    .sort()
    .map((name) => join(dir, name));
}

/** The run's calendar day (YYYY-MM-DD) in the configured timezone. */
export const runDay = (cfg: Pick<Config, 'timezone'>, now: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone }).format(now);

const NIGHT_MS = 12 * 3_600_000;

/** The night's day: the plan's, while that plan is under 12 hours old, so a run that goes past midnight keeps one day. */
export function nightDay(cfg: Config, now: Date): string {
  const plan = readJsonOr<{ day?: string; planned_at?: string }>(join(paths(cfg).run, 'plan.json'), {});
  const planAge = now.getTime() - Date.parse(plan.planned_at ?? '');
  return plan.day && planAge >= 0 && planAge < NIGHT_MS ? plan.day : runDay(cfg, now);
}

export const notesFile = (cfg: Config, now: Date) => join(paths(cfg).run, `notes-${nightDay(cfg, now)}.txt`);

export function note(cfg: Config, line: string, now = new Date()) {
  ensureDirs(cfg);
  appendFileSync(notesFile(cfg, now), `${scrub(cfg, line.replace(/\s+/g, ' ').trim())}\n`);
}
