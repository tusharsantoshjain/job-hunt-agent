import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { myYears, type Config } from './config.ts';
import { candidatesFor, ingestFit, type FitResult } from './fit.ts';
import { runGate } from './gate.ts';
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
});

export const day = (now: Date) => new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10); // IST
const notesFile = (cfg: Config, now: Date) => join(paths(cfg).run, `notes-${day(now)}.txt`);
const readJson = <T>(f: string, empty: T): T => (existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as T) : empty);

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
  const searches = s.queries.flatMap((q) => [...s.cities.map((c) => ({ search: q, location: c, country_code: s.country })),
    ...(s.include_remote ? [{ search: q, location: 'remote', country_code: s.country }] : [])]);
  const checked = readJson<Record<string, string>>(paths(cfg).careers, {});
  const careers = Object.entries(s.careers_pages)
    .sort(([a], [b]) => (checked[a] ?? '').localeCompare(checked[b] ?? ''))
    .slice(0, s.careers_pages_per_night)
    .map(([company, url]) => ({ company, url }));
  // Browser sources (Naukri, LinkedIn, Instahyre): one search page per term and city.
  const years = Math.floor(myYears(cfg, now));
  const web = (cfg.web ?? []).flatMap((w) => w.terms.flatMap((t) => s.cities.map((c) => ({
    source: w.source,
    url: w.url.replace('{q}', encodeURIComponent(t)).replace('{city}', encodeURIComponent(w.cities?.[c] ?? c)).replace('{years}', String(years)),
  }))));
  const plan = { day: day(now), my_years: myYears(cfg, now), searches, web, careers, max_age_days: cfg.filters.max_age_days };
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
  const checked = readJson<Record<string, string>>(paths(cfg).careers, {});
  for (const c of companies) checked[c] = now.toISOString();
  writeFileSync(paths(cfg).careers, JSON.stringify(checked, null, 2));
}

/** Gate over new jobs, then write candidates.json for the judge. */
export function gateStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  ensureDirs(cfg);
  const g = runGate(cfg, db, now);
  const filtered = Object.entries(g.filtered).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join('; ');
  note(cfg, `gate: ${g.candidates} candidates${g.waiting ? `, ${g.waiting} waiting for company data` : ''}${filtered ? `; filtered: ${filtered}` : ''}`, now);
  const cands = candidatesFor(db);
  writeFileSync(join(paths(cfg).run, 'candidates.json'), JSON.stringify(cands, null, 2));
  return { ...g, candidatesFile: join(paths(cfg).run, 'candidates.json'), toJudge: cands.length };
}

/** Reads every data/run/fit-reviewed-*.json written by the judge step. */
export function fitStep(cfg: Config, db: DatabaseSync, now = new Date()) {
  const run = paths(cfg).run;
  const results: FitResult[] = [];
  const bad: string[] = [];
  for (const f of readdirSync(run).filter((x) => /^fit-reviewed-.*\.json$/.test(x))) {
    try { results.push(...(JSON.parse(readFileSync(join(run, f), 'utf8')) as FitResult[])); } catch (e) { bad.push(`${f}: ${(e as Error).message}`); }
  }
  const r = ingestFit(cfg, db, results, now);
  const left = candidatesFor(db).length;
  note(cfg, `fit: ${r.match} matches, ${r.weak} weak${r.rejected.length ? `, ${r.rejected.length} results rejected (${r.rejected.slice(0, 3).join(', ')})` : ''}${bad.length ? `, unreadable: ${bad.join('; ')}` : ''}${left ? `; ${left} candidate(s) not scored, retried next run` : ''}`, now);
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
  const report = renderReport(cfg, db, day(now), { lines });
  const file = join(paths(cfg).reports, `${day(now)}.md`);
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
