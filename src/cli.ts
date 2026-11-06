import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { seedFromSheet, upsertCompanies, type RawCompany } from './companies.ts';
import { openDb } from './db.ts';
import { decide, pendingMatches } from './fit.ts';
import {
  atsStep,
  buildPlan,
  companiesDueStep,
  doctorIssues,
  fitStep,
  gateStep,
  hitsStep,
  ingestStep,
  jdStep,
  markCareers,
  note,
  paths,
  readJsonFile,
  reportStep,
  statusCounts,
  uninstallNightly,
} from './routine.ts';
import { ackSheet, planSheet, sheetCompanies, type SheetPlan, linkFixOps, type RoleCell } from './sheet.ts';

const USAGE = `jha: job-hunt-agent core (steps run by the nightly skill)

  plan                             write data/run/plan.json, start the day's notes
  hits <dir> [--final]             parse saved Indeed results (search-*.json|md) and browser hits (web-*.json), prefilter; prints what needs details
  ingest <dir | postings.json>     dir: saved Indeed details (details-*.md|json); file: a JSON postings array
  careers-done <company> ...       record careers pages checked tonight
  ats                              write data/run/ats-NN.js, one browser script per company job board (search.ats_boards)
  companies-due                    companies of new jobs and kept hits missing from the cache or past the refresh window
  companies-ingest <companies.json>
  gate                             match rules over new jobs; writes data/run/candidates.json
  fit-ingest                       read data/run/fit-reviewed-*.json
  report                           write data/reports/<day>.md from the day's notes
  note "<text>"                    add a line to the day's notes
  pending [--json]                 matches waiting for my decision
  decide <jobId> approve|reject ["reason"]
  jd <jobId>                       write the job's JD to data/applications/<id>-<company>/job.md for resume tailoring
  sheet-plan <sheet-rows.json>     plan Sheet writes for approved jobs
  sheet-ack <plan.json>            mark the planned jobs synced
  sheet-links <role-cells.json>     give every company row without a link the company search link
  status | doctor
  uninstall                        remove the old v1 launchd job (run on the Mac)`;

const print = (v: unknown) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));

// Only argument parsing and output here; the work lives in routine.ts and the modules it calls.
async function main(argv: string[]) {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help') return print(USAGE);
  const cfg = loadConfig();
  const db = openDb(paths(cfg).db);
  switch (cmd) {
    case 'plan': {
      const plan = buildPlan(cfg, new Date());
      return print({
        day: plan.day,
        searches: plan.searches.length,
        careers: plan.careers,
        planFile: join(paths(cfg).run, 'plan.json'),
      });
    }
    case 'hits': {
      const r = hitsStep(cfg, db, args[0], args.includes('--final'));
      // Indeed short links change on every call, so Indeed hits are listed by job id only.
      const keep = r.keep.map((h) => ({
        source: h.source,
        externalId: h.externalId,
        url: h.source === 'indeed' ? undefined : h.url,
        company: h.company,
        title: h.title,
        location: h.location,
      }));
      return print({ hits: r.hits, skipped: r.skipped, keep });
    }
    case 'ingest':
      return print(await ingestStep(cfg, db, args[0]));
    case 'careers-done':
      markCareers(cfg, args);
      return print(`marked ${args.length}`);
    case 'note':
      note(cfg, args.join(' '));
      return print('noted');
    case 'fit-ingest':
      return print(fitStep(cfg, db));
    case 'report':
      return print(reportStep(cfg, db).file);
    case 'companies-due':
      return print(companiesDueStep(cfg, db));
    case 'companies-ingest':
      return print(upsertCompanies(cfg, db, readJsonFile<RawCompany[]>(args[0])));
    case 'gate':
      return print(gateStep(cfg, db));
    case 'pending': {
      const matches = pendingMatches(cfg, db);
      if (args.includes('--json')) return print(matches.map(({ jd_text: _jd, fit_json: _fit, ...job }) => job));
      return print(
        matches.map((j) => `${j.id}\t${j.fit_score}\t${j.company}\t${j.title}\t${j.url}`).join('\n') ||
          'nothing pending',
      );
    }
    case 'decide': {
      const [id, verdict, ...why] = args;
      const jobId = Number(id);
      if (!Number.isInteger(jobId) || jobId <= 0 || (verdict !== 'approve' && verdict !== 'reject'))
        throw new Error('usage: decide <jobId> approve|reject ["reason"]');
      decide(db, jobId, verdict, why.join(' ').trim() || null);
      return print(`job ${id}: ${verdict}d`);
    }
    case 'sheet-plan': {
      const rows = readJsonFile<string[][]>(args[0]);
      const seededCompanies = seedFromSheet(cfg, db, sheetCompanies(rows));
      const plan = planSheet(cfg, db, rows);
      const planFile = join(paths(cfg).run, 'sheet-plan.json');
      writeFileSync(planFile, JSON.stringify(plan, null, 2));
      return print({ planFile, seededCompanies, ...plan });
    }
    case 'sheet-links': {
      const ops = linkFixOps(cfg, readJsonFile<RoleCell[]>(args[0]));
      const out = join(paths(cfg).run, 'sheet-links.json');
      writeFileSync(
        out,
        JSON.stringify({ spreadsheetId: cfg.sheet.spreadsheet_id, valueInputOption: 'USER_ENTERED', ops }, null, 2),
      );
      return print({ planFile: out, rowsToLink: ops.length, ops });
    }
    case 'sheet-ack':
      return print(`synced ${ackSheet(db, readJsonFile<SheetPlan>(args[0]))} job(s)`);
    case 'ats':
      return print(atsStep(cfg, db));
    case 'jd': {
      const jobId = Number(args[0]);
      if (!Number.isInteger(jobId) || jobId <= 0) throw new Error('usage: jd <jobId>');
      return print(jdStep(cfg, db, jobId));
    }
    case 'status':
      return print(statusCounts(db));
    case 'doctor': {
      const issues = doctorIssues(cfg);
      return print(issues.length ? `doctor:\n- ${issues.join('\n- ')}` : 'doctor: clean');
    }
    case 'uninstall':
      return print(uninstallNightly());
    default:
      throw new Error(`unknown command ${cmd}\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
