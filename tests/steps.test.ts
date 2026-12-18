import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { ingestFit } from '../src/fit.ts';
import { ingestPostings } from '../src/ingest.ts';
import {
  boardsStep,
  backupDb,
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
} from '../src/steps.ts';
import { doctorIssues } from '../src/doctor.ts';
import { note, paths } from '../src/files.ts';
import { fit, memDb, NOW, posting, testConfig, twoCandidates } from './helpers.ts';

test('buildPlan rotates careers pages, oldest first, only after markCareers', () => {
  const cfg = testConfig((rawConfig) => {
    rawConfig.search.careers_pages = { A: 'https://a', B: 'https://b', C: 'https://c' };
    rawConfig.search.careers_pages_per_night = 2;
  });
  const plan = buildPlan(cfg, NOW);
  assert.equal(plan.searches.length, cfg.search.queries.length * (cfg.search.cities.length + 1));
  assert.deepEqual(
    plan.careers.map((careerPage) => careerPage.company),
    ['A', 'B'],
  );
  assert.equal(plan.my_years, 2);
  assert.ok(
    plan.web.some(
      (webSearch) => webSearch.url === 'https://www.naukri.com/software-engineer-jobs-in-bengaluru?experience=2',
    ),
  );
  assert.ok(
    plan.web.some((webSearch) =>
      webSearch.url.includes('instahyre.com/search-jobs/?skills=Node.js&locations=Gurgaon&years=2'),
    ),
  );
  assert.ok(
    plan.web.some((webSearch) =>
      webSearch.url.endsWith('query=software%20engineer&locations=Pune&experienceRanges=2~2'),
    ),
  );
  assert.deepEqual(
    buildPlan(cfg, NOW).careers.map((careerPage) => careerPage.company),
    ['A', 'B'],
  );
  markCareers(cfg, ['A', 'B'], NOW);
  assert.deepEqual(buildPlan(cfg, NOW).careers.map((careerPage) => careerPage.company)[0], 'C');
});

test('a run that goes past midnight keeps the plan day for its notes and report', async () => {
  const { cfg, db } = await twoCandidates();
  const evening = new Date('2026-10-29T17:10:00Z'); // 22:40 in Kolkata
  const afterMidnight = new Date('2026-10-29T19:00:00Z'); // 00:30 the next day
  buildPlan(cfg, evening);
  note(cfg, 'scout: before midnight', evening);
  note(cfg, 'gate: after midnight', afterMidnight);
  note(cfg, 'plan again: keeps the earlier lines', evening);
  buildPlan(cfg, evening);
  const reportResult = reportStep(cfg, db, afterMidnight);
  assert.ok(reportResult.file.endsWith('2026-10-29.md'));
  assert.match(reportResult.report, /before midnight[\s\S]*after midnight/);
  // Next evening the old plan no longer decides the day.
  assert.ok(reportStep(cfg, db, new Date('2026-10-30T17:10:00Z')).file.endsWith('2026-10-30.md'));
});

test('run steps: plan, gate, fit, report', async () => {
  const { cfg, db } = await twoCandidates();
  db.exec("UPDATE jobs SET status = 'new'");
  buildPlan(cfg, NOW);
  note(cfg, 'scout: 2 new postings', NOW);
  assert.equal(gateStep(cfg, db, NOW).toJudge, 0); // both wait for a pay lookup
  const salaryResult = salaryStep(cfg, db, undefined, true, NOW);
  assert.equal(salaryResult.toJudge, 2);
  const candidates = JSON.parse(readFileSync(salaryResult.candidatesFile, 'utf8')) as { jobId: number }[];
  writeFileSync(join(paths(cfg).run, 'fit-reviewed-1.json'), JSON.stringify([fit(candidates[0]!.jobId, 82)]));
  const fitResult = fitStep(cfg, db, NOW);
  assert.equal(fitResult.match, 1);
  assert.equal(fitResult.unscored, 1);
  const reportResult = reportStep(cfg, db, NOW);
  assert.ok(existsSync(reportResult.file));
  assert.match(
    reportResult.report,
    /- scout: 2 new postings\n- gate: 2 candidates\n- salary: 0 verified, 0 under the floor, 2 not found\n- fit: 1 matches, 0 weak; 1 candidate\(s\) not scored/,
  );
  assert.match(reportResult.report, /career profile/);
});

test('jdStep writes the posting, fit gaps and full JD for tailoring; an unknown id fails', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 82, { gaps: ['Kafka', 'Kubernetes'] })], NOW);
  const { dir, file } = jdStep(cfg, db, 1);
  assert.equal(dir, join(paths(cfg).applications, '1-tesco'));
  const jdMarkdown = readFileSync(file, 'utf8');
  assert.match(jdMarkdown, /^# SDE II at Tesco\n/);
  assert.match(jdMarkdown, /- Posting: https:\/\/to\.indeed\.com\/tesco\n- Fit 82; gaps: Kafka; Kubernetes\n/);
  assert.match(jdMarkdown, /## Job description\n\nTesco 2-4 years Java\./);
  assert.doesNotMatch(readFileSync(jdStep(cfg, db, 2).file, 'utf8'), /- Fit/); // not scored yet
  assert.throws(() => jdStep(cfg, db, 99), /no job 99/);
});

test('boardsStep reads every board in Node, decodes HTML and keeps going when one board fails', async () => {
  const cfg = testConfig((rawConfig) => {
    rawConfig.search.ats_boards = [
      { company: 'Acme', ats: 'greenhouse', board: 'acme' },
      { company: 'Gone', ats: 'lever', board: 'gone' },
    ];
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) =>
    url.includes('/boards/acme/')
      ? Response.json({
          jobs: [
            {
              id: 7,
              title: 'Software Engineer II',
              location: { name: 'Pune, India' },
              first_published: NOW.toISOString(),
              content: '&lt;p&gt;Java &amp;amp; Spring&lt;/p&gt;',
            },
          ],
        })
      : new Response('', { status: 404 })) as typeof fetch;
  try {
    const result = await boardsStep(cfg, NOW);
    assert.equal(result.postings, 1);
    assert.match(result.errors[0]!, /^Gone: .*404/);
    const [posting] = JSON.parse(readFileSync(result.file, 'utf8'));
    assert.equal(posting.url, 'https://boards.greenhouse.io/acme/jobs/7');
    assert.equal(posting.jdText, 'Java & Spring');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('hits, ingest and companies-due read the saved scout output of a night', async () => {
  const cfg = testConfig();
  const db = memDb();
  const dir = join(paths(cfg).inbox, 'raw', 'night');
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(REPO, 'tests', 'fixtures', 'indeed-search.json'), join(dir, 'search-01.json'));
  writeFileSync(
    join(dir, 'web-naukri.json'),
    JSON.stringify([
      {
        source: 'naukri',
        url: 'https://www.naukri.com/job/1',
        company: 'Goodco',
        title: 'Software Engineer',
        location: 'Pune',
        postedAt: 'Today',
        experience: '1-3 Yrs',
      },
    ]),
  );
  const hits = hitsStep(cfg, db, dir, true);
  assert.equal(hits.hits, 3); // 2 Indeed cards + 1 browser card
  assert.ok(hits.keep.some((hit) => hit.company === 'Goodco'));
  assert.deepEqual(JSON.parse(readFileSync(join(paths(cfg).run, 'hits-keep.json'), 'utf8')), hits.keep);

  copyFileSync(join(REPO, 'tests', 'fixtures', 'indeed-details.md'), join(dir, 'details-1.md'));
  writeFileSync(join(dir, 'details-2.md'), 'not a job posting');
  const ingested = await ingestStep(cfg, db, dir, async () => 'ok');
  assert.equal(ingested.received, 1);
  assert.equal(ingested.unparsed, 1);
  assert.ok(companiesDueStep(cfg, db).includes('Goodco')); // kept hits need company facts before details

  const notes = readFileSync(
    join(
      paths(cfg).run,
      `notes-${new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone }).format(new Date())}.txt`,
    ),
    'utf8',
  );
  assert.match(notes, /scout: 1 Indeed searches, 1 web source files, 3 hits/);
  assert.match(notes, /ingest night: .* 0 dead, 1 unreadable/);
  assert.throws(() => hitsStep(cfg, db, join(dir, 'missing'), false), /folder not found/);
  await assert.rejects(
    ingestStep(cfg, db, join(dir, 'none.json'), async () => 'ok'),
    /file not found/,
  );
});

test('doctor reports a missing profile, then a profile older than the vault notes', () => {
  const cfg = testConfig();
  assert.match(doctorIssues(cfg).join('\n'), /missing .*profile\.md/);
  writeFileSync(cfg.profile_path, '# profile');
  assert.deepEqual(doctorIssues(cfg), []);
  const notes = join(cfg.vault.root, cfg.vault.folders[0]!, 'deep');
  mkdirSync(notes, { recursive: true });
  writeFileSync(join(notes, 'new-win.md'), 'shipped it');
  utimesSync(cfg.profile_path, new Date('2026-01-01'), new Date('2026-01-01'));
  assert.deepEqual(doctorIssues(cfg), ['career profile is older than vault notes']);
});

test('backupDb copies the database once a day', async () => {
  const { cfg, db } = await twoCandidates();
  const file = backupDb(cfg, db, '2026-10-29');
  assert.ok(file.endsWith('backups/jobs-2026-10-29.db'));
  db.exec('DELETE FROM jobs');
  assert.equal(backupDb(cfg, db, '2026-10-29'), file); // the first copy of the day stays
  const copy = openDb(file);
  assert.equal((copy.prepare('SELECT COUNT(*) AS count FROM jobs').get() as { count: number }).count, 2);
});

test('companies-due asks for at most 25 companies a night, stored jobs first', () => {
  const cfg = testConfig();
  const db = memDb();
  const names = Array.from({ length: 30 }, (_, index) => `Company ${String.fromCharCode(65 + (index % 26))}${index}`);
  ingestPostings(
    cfg,
    db,
    names.map((company, index) =>
      posting({ company, url: `https://to.indeed.com/${index}`, jdText: `${company} role. `.repeat(20) }),
    ),
    NOW,
  );
  buildPlan(cfg, NOW);
  writeFileSync(join(paths(cfg).run, 'hits-keep.json'), JSON.stringify([{ company: 'Hit Only' }]));
  const due = companiesDueStep(cfg, db, NOW);
  assert.equal(due.length, 25);
  assert.equal(due[0], names[0]);
  assert.ok(!due.includes('Hit Only'));
  assert.match(readFileSync(join(paths(cfg).run, `notes-${buildPlan(cfg, NOW).day}.txt`), 'utf8'), /6 more due/);
});

test('recentlySynced lists jobs written to the Sheet in the last N days, best first', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 88)], NOW);
  db.prepare("UPDATE jobs SET status = 'synced'").run();
  db.prepare("UPDATE jobs SET updated_at = '2026-09-01T00:00:00Z' WHERE id = 1").run();
  assert.deepEqual(
    recentlySynced(db, 14, NOW).map((job: any) => job.id),
    [2],
  );
});

test('run log row holds only the notes written since this run planned', () => {
  const cfg = testConfig((rawConfig) => {
    rawConfig.timezone = 'Asia/Kolkata';
  });
  const start = new Date('2026-12-16T06:16:00Z');
  buildPlan(cfg, start);
  note(cfg, 'part 1 line', start);
  buildPlan(cfg, new Date('2026-12-16T07:46:00Z'));
  note(cfg, 'gate: 2 candidates', start);
  note(cfg, 'fit: 1 matches', start);
  const row = runLogStep(cfg, 'Part 2', new Date('2026-12-16T08:30:00Z'));
  assert.equal(row.range, "'Run log'!A:E");
  assert.deepEqual(row.values, [['2026-12-16', 'Part 2', '13:16', '14:00', 'gate: 2 candidates | fit: 1 matches']]);
});
