import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { companiesDue, seedFromSheet, upsertCompanies, type RawCompany } from './companies.ts';
import { jobsWithStatus, openDb } from './db.ts';
import { decide, pendingMatches } from './fit.ts';
import { httpLinkCheck, ingestPostings, parseIndeedDetails, parseIndeedSearch, prefilter, type Hit, type RawPosting } from './normalize.ts';
import { buildPlan, fitStep, gateStep, markCareers, note, paths, profileStale, reportStep, uninstallNightly } from './routine.ts';
import { ackSheet, planSheet, sheetCompanies } from './sheet.ts';

const USAGE = `jha: job-hunt-agent core (steps run by the nightly skill)

  plan                             write data/run/plan.json, start the day's notes
  hits <dir> [--final]             parse saved Indeed results (search-*.json|md) and browser hits (web-*.json), prefilter; prints what needs details
  ingest <dir | postings.json>     dir: saved Indeed details (details-*.md|json); file: a JSON postings array
  careers-done <company> ...       record careers pages checked tonight
  companies-due                    companies of new jobs and kept hits missing from the cache or past the refresh window
  companies-ingest <companies.json>
  gate                             match rules over new jobs; writes data/run/candidates.json
  fit-ingest                       read data/run/fit-reviewed-*.json
  report                           write data/reports/<day>.md from the day's notes
  note "<text>"                    add a line to the day's notes
  pending [--json]                 matches waiting for my decision
  decide <jobId> approve|reject ["reason"]
  sheet-plan <sheet-rows.json>     plan Sheet writes for approved jobs
  sheet-ack <plan.json>            mark the planned jobs synced
  status | doctor
  uninstall                        remove the old v1 launchd job (run on the Mac)`;

const readJson = <T>(f: string | undefined): T => {
  if (!f || !existsSync(f)) throw new Error(`file not found: ${f ?? '(none)'}`);
  return JSON.parse(readFileSync(f, 'utf8')) as T;
};
const filesIn = (dir: string | undefined, re: RegExp) => {
  if (!dir || !existsSync(dir)) throw new Error(`folder not found: ${dir ?? '(none)'}`);
  return readdirSync(dir).filter((f) => re.test(f)).sort().map((f) => join(dir, f));
};
const print = (v: unknown) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help') return print(USAGE);
  const cfg = loadConfig();
  const db = openDb(paths(cfg).db);
  switch (cmd) {
    case 'plan': {
      const p = buildPlan(cfg, new Date());
      return print({ day: p.day, searches: p.searches.length, careers: p.careers, planFile: join(paths(cfg).run, 'plan.json') });
    }
    case 'hits': {
      const files = filesIn(rest[0], /^search-.*\.(json|md)$/);
      const webFiles = filesIn(rest[0], /^web-.*\.json$/);
      const hits = [...files.flatMap((f) => parseIndeedSearch(readFileSync(f, 'utf8'))), ...webFiles.flatMap((f) => readJson<Hit[]>(f))];
      const r = prefilter(cfg, db, hits);
      writeFileSync(join(paths(cfg).run, 'hits-keep.json'), JSON.stringify(r.keep, null, 2));
      if (rest.includes('--final')) note(cfg, `scout: ${files.length} Indeed searches, ${webFiles.length} web source files, ${hits.length} hits, ${r.keep.length} need details`);
      return print({ hits: hits.length, skipped: r.skipped, keep: r.keep.map((h) => ({ source: h.source, externalId: h.externalId, url: h.source === 'indeed' ? undefined : h.url, company: h.company, title: h.title, location: h.location })) });
    }
    case 'ingest': {
      const src = rest[0];
      let postings: RawPosting[];
      let bad = 0;
      if (src && existsSync(src) && statSync(src).isDirectory()) {
        postings = [];
        for (const f of filesIn(src, /^details-.*\.(json|md)$/)) { const p = parseIndeedDetails(readFileSync(f, 'utf8')); if (p) postings.push(p); else bad++; }
      } else postings = readJson<RawPosting[]>(src);
      const r = await ingestPostings(cfg, db, postings, httpLinkCheck);
      note(cfg, `ingest ${src?.split('/').at(-1)}: ${r.added} new, ${r.duplicate} duplicate, ${r.stale} stale, ${r.dead} dead, ${r.invalid + bad} unreadable`);
      return print({ ...r, unparsed: bad });
    }
    case 'careers-done':
      markCareers(cfg, rest);
      return print(`marked ${rest.length}`);
    case 'note':
      note(cfg, rest.join(' '));
      return print('noted');
    case 'fit-ingest':
      return print(fitStep(cfg, db));
    case 'report':
      return print(reportStep(cfg, db).file);
    case 'companies-due': {
      const kept = join(paths(cfg).run, 'hits-keep.json');
      const names = [...jobsWithStatus(db, 'new').map((j) => j.company), ...(existsSync(kept) ? readJson<{ company: string }[]>(kept).map((h) => h.company) : [])];
      return print(companiesDue(cfg, db, names));
    }
    case 'companies-ingest':
      return print(upsertCompanies(cfg, db, readJson<RawCompany[]>(rest[0])));
    case 'gate':
      return print(gateStep(cfg, db));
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
    case 'uninstall':
      return print(uninstallNightly());
    default:
      throw new Error(`unknown command ${cmd}\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((e: Error) => { console.error(e.message); process.exit(1); });
