import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { candidatesFor, ingestFit, type FitResult } from './fit.ts';
import { runGate } from './gate.ts';
import { renderReport } from './report.ts';
import { scrub } from './scrub.ts';

export interface Exec { (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }): { code: number; stdout: string; stderr: string } }
export interface Deps { exec: Exec; now: Date; notify: (title: string, text: string) => void }

export const realExec: Exec = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8', timeout: opts.timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? String(r.error) : '') };
};

export const realDeps = (): Deps => ({
  exec: realExec,
  now: new Date(),
  notify: (title, text) => { try { execFileSync('osascript', ['-e', `display notification ${JSON.stringify(text.slice(0, 200))} with title ${JSON.stringify(title)}`]); } catch { /* no GUI */ } },
});

export const paths = (cfg: Config) => ({
  db: join(cfg.data_dir, 'jobs.db'),
  inbox: join(cfg.data_dir, 'inbox'),
  run: join(cfg.data_dir, 'run'),
  reports: join(cfg.data_dir, 'reports'),
  log: join(cfg.data_dir, 'logs', 'nightly.log'),
  careers: join(cfg.data_dir, 'careers-checked.json'),
});

// Headless runs approve only these. Connector tools from claude.ai show up in Claude Code as mcp__claude_ai_<Name>__*.
const TOOLS = {
  scout: ['Bash(bin/jha:*)', 'Read', 'Write', 'WebSearch', 'WebFetch', 'mcp__claude_ai_Indeed'],
  judge: ['Bash(bin/jha:*)', 'Read', 'Write', 'Task', 'Agent'],
};

function claude(cfg: Config, d: Deps, skill: keyof typeof TOOLS): { ok: boolean; text: string } {
  const args = ['-p', `/job-hunt-agent:${skill}`, '--plugin-dir', cfg.repo, '--output-format', 'text', '--permission-mode', 'acceptEdits', '--allowedTools', ...TOOLS[skill]];
  const r = d.exec('claude', args, { cwd: cfg.repo, timeoutMs: 40 * 60_000 });
  return { ok: r.code === 0, text: (r.code === 0 ? r.stdout : r.stderr || r.stdout).trim() };
}

const lastLine = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 200) ?? '';
const day = (now: Date) => new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10); // IST

/** Tonight's search list for the scout skill. */
export function buildPlan(cfg: Config, now: Date) {
  const s = cfg.search;
  const searches = s.queries.flatMap((q) => [...s.cities.map((c) => ({ search: q, location: c, country_code: s.country })),
    ...(s.include_remote ? [{ search: q, location: 'remote', country_code: s.country }] : [])]);
  const file = paths(cfg).careers;
  const checked: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const careers = Object.entries(s.careers_pages)
    .sort(([a], [b]) => (checked[a] ?? '').localeCompare(checked[b] ?? ''))
    .slice(0, s.careers_pages_per_night)
    .map(([company, url]) => ({ company, url }));
  for (const c of careers) checked[c.company] = now.toISOString();
  return { day: day(now), searches, careers, max_age_days: cfg.filters.max_age_days, checked };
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

export function nightly(cfg: Config, db: DatabaseSync, d: Deps): { report: string; lines: string[] } {
  const p = paths(cfg);
  for (const dir of [p.inbox, p.run, p.reports, dirname(p.log)]) mkdirSync(dir, { recursive: true });
  const lines: string[] = [];
  const plan = buildPlan(cfg, d.now);
  const { checked, ...forSkill } = plan;
  writeFileSync(join(p.run, 'plan.json'), JSON.stringify(forSkill, null, 2));

  const scout = claude(cfg, d, 'scout');
  lines.push(scout.ok ? `scout: ${lastLine(scout.text)}` : `scout failed: ${lastLine(scout.text)}`);
  if (scout.ok) writeFileSync(p.careers, JSON.stringify(checked, null, 2));

  const g = runGate(cfg, db, d.now);
  const filtered = Object.entries(g.filtered).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join('; ');
  lines.push(`gate: ${g.candidates} candidates${g.waiting ? `, ${g.waiting} waiting for company data` : ''}${filtered ? `; filtered: ${filtered}` : ''}`);

  const cands = candidatesFor(db);
  if (cands.length) {
    const reviewed = () => readdirSync(p.run).filter((f) => /^fit-(judged|reviewed)-.*\.json$/.test(f));
    for (const f of reviewed()) rmSync(join(p.run, f));
    writeFileSync(join(p.run, 'candidates.json'), JSON.stringify(cands, null, 2));
    const judge = claude(cfg, d, 'judge');
    if (!judge.ok) lines.push(`judge failed: ${lastLine(judge.text)}`);
    const results: FitResult[] = [];
    for (const f of reviewed().filter((x) => x.startsWith('fit-reviewed-'))) {
      try { results.push(...(JSON.parse(readFileSync(join(p.run, f), 'utf8')) as FitResult[])); }
      catch (e) { lines.push(`${f} unreadable: ${(e as Error).message}`); }
    }
    const r = ingestFit(cfg, db, results, d.now);
    lines.push(`fit: ${r.match} matches, ${r.weak} weak${r.rejected.length ? `, ${r.rejected.length} results rejected (${r.rejected.slice(0, 3).join(', ')})` : ''}`);
    const unscored = cands.length - r.match - r.weak;
    if (unscored > 0) lines.push(`${unscored} candidate(s) not scored; they are retried tomorrow`);
  }
  if (profileStale(cfg)) lines.push('career profile is older than your vault notes: run /job-hunt-agent:profile');

  const report = renderReport(cfg, db, plan.day, { lines });
  writeFileSync(join(p.reports, `${plan.day}.md`), report);
  appendFileSync(p.log, scrub(cfg, `${d.now.toISOString()} nightly\n${lines.map((l) => `  ${l}`).join('\n')}\n`));
  const n = (db.prepare("SELECT COUNT(*) n FROM jobs WHERE status = 'match'").get() as { n: number }).n;
  d.notify('Job matches', n ? `${n} match(es) to review. Run /job-hunt-agent:review` : 'No new matches tonight');
  return { report, lines };
}

const LABEL = 'com.job-hunt-agent.nightly';
const plistFile = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);

export function plist(cfg: Config, nodeBin: string): string {
  const path = [dirname(nodeBin), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  const log = paths(cfg).log;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${join(cfg.repo, 'bin', 'jha')}</string><string>nightly</string></array>
  <key>WorkingDirectory</key><string>${cfg.repo}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${path}</string></dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>${cfg.nightly.hour}</integer><key>Minute</key><integer>${cfg.nightly.minute}</integer></dict>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

export function installNightly(cfg: Config, exec: Exec = realExec): string {
  const file = plistFile();
  const uid = String(process.getuid?.() ?? 501);
  mkdirSync(dirname(file), { recursive: true });
  mkdirSync(dirname(paths(cfg).log), { recursive: true });
  exec('launchctl', ['bootout', `gui/${uid}`, file], { cwd: cfg.repo, timeoutMs: 10_000 });
  writeFileSync(file, plist(cfg, process.execPath));
  const r = exec('launchctl', ['bootstrap', `gui/${uid}`, file], { cwd: cfg.repo, timeoutMs: 10_000 });
  return r.code === 0 ? `loaded ${LABEL} at ${cfg.nightly.hour}:${String(cfg.nightly.minute).padStart(2, '0')}` : `load failed: ${r.stderr.trim()}`;
}

export function uninstallNightly(cfg: Config, exec: Exec = realExec): string {
  const file = plistFile();
  if (!existsSync(file)) return 'not installed';
  exec('launchctl', ['bootout', `gui/${String(process.getuid?.() ?? 501)}`, file], { cwd: cfg.repo, timeoutMs: 10_000 });
  rmSync(file);
  return 'unloaded';
}
