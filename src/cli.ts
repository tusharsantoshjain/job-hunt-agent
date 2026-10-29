import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { companiesDue, seedFromSheet, upsertCompanies, type RawCompany } from './companies.ts';
import { jobsWithStatus, openDb } from './db.ts';
import { decide, pendingMatches } from './fit.ts';
import { runGate } from './gate.ts';
import { httpLinkCheck, ingestPostings, prefilter, type Hit, type RawPosting } from './normalize.ts';
import { installNightly, nightly, paths, profileStale, realDeps, uninstallNightly } from './routine.ts';
import { ackSheet, planSheet, sheetCompanies } from './sheet.ts';

const USAGE = `jha: job-hunt-agent core

  nightly                          full run: scout (claude), gate, fit judge (claude), report
  prefilter <hits.json>            which search hits need a details call (prints JSON)
  ingest <postings.json>           normalize, dedupe, age and link check, store
  companies-due                    companies of new jobs missing from the cache or older than the refresh window
  companies-ingest <companies.json>
  gate                             apply the match rules to new jobs
  pending [--json]                 matches waiting for my decision
  decide <jobId> approve|reject ["reason"]
  sheet-plan <sheet-rows.json>     plan Sheet writes for approved jobs (rows from the first data row, A..K)
  sheet-ack <plan.json>            mark the planned jobs synced
  status                           job counts by status
  doctor                           check config, data dir, profile
  install | uninstall              nightly launchd job`;

const readJson = <T>(f: string | undefined): T => {
  if (!f || !existsSync(f)) throw new Error(`file not found: ${f ?? '(none)'}`);
  return JSON.parse(readFileSync(f, 'utf8')) as T;
};
const print = (v: unknown) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help') return print(USAGE);
  const cfg = loadConfig();
  const db = openDb(paths(cfg).db);
  switch (cmd) {
    case 'nightly': {
      const r = nightly(cfg, db, realDeps());
      return print(r.lines.join('\n'));
    }
    case 'prefilter': {
      const r = prefilter(cfg, db, readJson<Hit[]>(rest[0]));
      return print({ keep: r.keep, skipped: r.skipped });
    }
    case 'ingest':
      return print(await ingestPostings(cfg, db, readJson<RawPosting[]>(rest[0]), httpLinkCheck));
    case 'companies-due': {
      const names = jobsWithStatus(db, 'new').map((j) => j.company);
      return print(companiesDue(cfg, db, names));
    }
    case 'companies-ingest':
      return print(upsertCompanies(cfg, db, readJson<RawCompany[]>(rest[0])));
    case 'gate':
      return print(runGate(cfg, db));
    case 'pending': {
      const m = pendingMatches(cfg, db);
      if (rest.includes('--json')) return print(m.map(({ jd_text: _jd, fit_json: _f, ...j }) => j));
      return print(m.map((j) => `${j.id}\t${j.fit_score}\t${j.company}\t${j.title}\t${j.url}`).join('\n') || 'nothing pending');
    }
    case 'decide': {
      const [id, verdict, ...why] = rest;
      if (!id || (verdict !== 'approve' && verdict !== 'reject')) throw new Error('usage: decide <jobId> approve|reject ["reason"]');
      decide(db, Number(id), verdict, why.join(' ').trim() || null);
      return print(`job ${id}: ${verdict}d`);
    }
    case 'sheet-plan': {
      const rows = readJson<string[][]>(rest[0]);
      const seeded = seedFromSheet(cfg, db, sheetCompanies(rows));
      const plan = planSheet(cfg, db, rows);
      const out = join(paths(cfg).run, 'sheet-plan.json');
      writeFileSync(out, JSON.stringify(plan, null, 2));
      return print({ planFile: out, seededCompanies: seeded, ...plan });
    }
    case 'sheet-ack':
      return print(`synced ${ackSheet(db, readJson(rest[0]))} job(s)`);
    case 'status':
      return print(db.prepare('SELECT status, COUNT(*) n FROM jobs GROUP BY status ORDER BY n DESC').all());
    case 'doctor': {
      const issues = [
        !existsSync(cfg.profile_path) && `missing ${cfg.profile_path}: run /job-hunt-agent:profile`,
        existsSync(cfg.profile_path) && profileStale(cfg) && 'career profile is older than vault notes',
        cfg.sheet.spreadsheet_id === 'your-sheet-id' && 'sheet.spreadsheet_id is still the example value',
        Number(process.versions.node.split('.')[0]) < 22 && `node ${process.versions.node} is too old (need 22.18+)`,
      ].filter(Boolean);
      return print(issues.length ? `doctor:\n- ${issues.join('\n- ')}` : 'doctor: clean');
    }
    case 'install':
      return print(installNightly(cfg));
    case 'uninstall':
      return print(uninstallNightly(cfg));
    default:
      throw new Error(`unknown command ${cmd}\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((e: Error) => { console.error(e.message); process.exit(1); });
