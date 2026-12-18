import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { seedFromSheet, upsertCompanies, type RawCompany } from './companies.ts';
import { openDb } from './db.ts';
import { doctorIssues } from './doctor.ts';
import { note, paths, readJsonFile, runDay } from './files.ts';
import {
  backupDb,
  boardsStep,
  buildPlan,
  companiesDueStep,
  fitStep,
  gateStep,
  hitsStep,
  ingestStep,
  jdStep,
  markCareers,
  recentlySynced,
  reportStep,
  runLogStep,
  salaryStep,
  statusCounts,
} from './steps.ts';
import { salaryDue } from './salary.ts';
import { nudges, referralsFrom, scorecard } from './tracker.ts';
import { ackSheet, planSheet, sheetCompanies, type SheetPlan, linkFixOps, type RoleCell } from './sheet.ts';

const USAGE = `jha: job-hunt-agent core (steps run by the nightly skill)

  plan                             write data/run/plan.json and back up jobs.db; notes and the report use the plan's day until morning
  hits <dir> [--final]             parse saved Indeed results (search-*.json|md) and browser hits (web-*.json), prefilter; prints what needs details
  ingest <dir | postings.json>     dir: saved Indeed details (details-*.md|json); file: a JSON postings array
  careers-done <company> ...       record careers pages checked tonight
  boards                           read every company job board (search.ats_boards) into data/boards/boards-<day>.json; run on the Mac
  companies-due                    up to 25 companies missing from the cache or past the refresh window, stored jobs' first
  companies-ingest <companies.json>
  gate                             match rules over new jobs; writes data/run/candidates.json
  salary-due                       companies of candidates waiting for a pay lookup, with the page to try
  salary-ingest [bands.json] [--rest-not-found]   apply looked-up pay bands; rewrites candidates.json
  fit-ingest                       read data/run/fit-reviewed-*.json
  report                           write data/reports/<day>.md from the day's notes
  note "<text>"                    add a line to the day's notes
  recent [days]                    jobs written to the Sheet in the last N days (default 14), for resume tailoring
  jd <jobId>                       write the job's JD to data/applications/<id>-<company>/job.md for resume tailoring
  sheet-plan <sheet-rows.json> [referral-rows.json]   plan Sheet writes for the matches (Stage "To review")
  tracker <sheet-rows.json> [referral-rows.json]      follow-ups due today and the week's scorecard
  sheet-ack <plan.json>            mark the planned jobs synced
  run-log <part>                   this run's row for the Run log tab (append it with the Sheets connector)
  sheet-links <role-cells.json>     give every company row without a link the company search link
  status | doctor`;

const print = (output: unknown) => console.log(typeof output === 'string' ? output : JSON.stringify(output, null, 2));

// Only argument parsing and output here; the work lives in steps.ts and the modules it calls.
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
        backup: backupDb(cfg, db, plan.day),
        searches: plan.searches.length,
        careers: plan.careers,
        planFile: join(paths(cfg).run, 'plan.json'),
      });
    }
    case 'hits': {
      const result = hitsStep(cfg, db, args[0], args.includes('--final'));
      // Indeed hits carry their job id for get_job_details and their link for the browser fallback.
      const keep = result.keep.map((hit) => ({
        source: hit.source,
        externalId: hit.externalId,
        url: hit.url,
        company: hit.company,
        title: hit.title,
        location: hit.location,
      }));
      return print({ hits: result.hits, skipped: result.skipped, keep });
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
    case 'salary-due':
      return print(salaryDue(cfg, db));
    case 'salary-ingest': {
      const file = args.find((arg) => !arg.startsWith('--'));
      return print(salaryStep(cfg, db, file, args.includes('--rest-not-found')));
    }
    case 'recent': {
      const days = args[0] ? Number(args[0]) : 14;
      if (!Number.isInteger(days) || days <= 0) throw new Error('usage: recent [days]');
      const jobs = recentlySynced(db, days);
      const lines = jobs.map((job) => [job.id, job.fit_score, job.company, job.title, job.url].join('\t'));
      return print(lines.join('\n') || 'none');
    }
    case 'sheet-plan': {
      const rows = readJsonFile<string[][]>(args[0]);
      const seededCompanies = seedFromSheet(cfg, db, sheetCompanies(rows));
      const referralRows = args[1] ? readJsonFile<string[][]>(args[1]) : [];
      const plan = planSheet(cfg, db, rows, new Date(), referralsFrom(referralRows));
      const planFile = join(paths(cfg).run, 'sheet-plan.json');
      writeFileSync(planFile, JSON.stringify(plan, null, 2));
      return print({ planFile, seededCompanies, ...plan });
    }
    case 'sheet-links': {
      const ops = linkFixOps(cfg, readJsonFile<RoleCell[]>(args[0]));
      const planFile = join(paths(cfg).run, 'sheet-links.json');
      writeFileSync(
        planFile,
        JSON.stringify({ spreadsheetId: cfg.sheet.spreadsheet_id, valueInputOption: 'USER_ENTERED', ops }, null, 2),
      );
      return print({ planFile, rowsToLink: ops.length, ops });
    }
    case 'run-log':
      return print(runLogStep(cfg, args.join(' ') || 'manual'));
    case 'tracker': {
      const rows = readJsonFile<string[][]>(args[0]);
      const referralRows = args[1] ? readJsonFile<string[][]>(args[1]) : [];
      const today = runDay(cfg, new Date());
      return print({
        nudges: nudges(rows, cfg.sheet.first_data_row, today),
        scorecard: scorecard(rows, referralRows, today),
      });
    }
    case 'sheet-ack':
      return print(`synced ${ackSheet(db, readJsonFile<SheetPlan>(args[0]))} job(s)`);
    case 'boards':
      return print(await boardsStep(cfg));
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
    default:
      throw new Error(`unknown command ${cmd}\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
