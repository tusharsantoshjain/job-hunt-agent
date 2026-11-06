import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { upsertCompanies } from '../src/companies.ts';
import { decide, ingestFit, pendingMatches, type FitResult } from '../src/fit.ts';
import { runGate } from '../src/gate.ts';
import { ingestPostings } from '../src/normalize.ts';
import { renderReport } from '../src/report.ts';
import { buildPlan, fitStep, gateStep, markCareers, note, paths, reportStep } from '../src/routine.ts';
import { scrub } from '../src/scrub.ts';
import { ackSheet, companyJobsUrl, FIND_ROLES, linkFixOps, planSheet, roleCell } from '../src/sheet.ts';
import { memDb, NOW, okLink, posting, testConfig } from './helpers.ts';

const fit = (jobId: number, score: number, o: Partial<FitResult> = {}): FitResult => ({
  jobId, score, dimensions: { skills: score, years: 80, domain: 60, seniority: 80 }, gaps: ['Kafka'], why: 'Java and Spring Boot match',
  reviewer: { agree: true, score, note: 'ok' }, ...o,
});

async function twoCandidates(over?: (c: Record<string, any>) => void) {
  const cfg = testConfig(over);
  const db = memDb();
  await ingestPostings(cfg, db, [
    posting({ company: 'Tesco', title: 'SDE II', url: 'https://to.indeed.com/tesco', jdText: 'Tesco 2-4 years Java. '.repeat(20) }),
    posting({ company: 'Mastercard', title: 'Software Engineer II', url: 'https://to.indeed.com/mc', jdText: 'Mastercard 2+ years. '.repeat(20) }),
  ], okLink, NOW);
  const big = { hqCountry: 'US', employees: '10,000+', ratingOverall: 4, ratingWlb: 4, tier: 'GCC / bank' };
  upsertCompanies(cfg, db, [{ name: 'Tesco', ...big }, { name: 'Mastercard', ...big }], NOW);
  runGate(cfg, db, NOW);
  return { cfg, db };
}

test('ingestFit validates, uses the reviewer score and scrubs internal terms', async () => {
  const { cfg, db } = await twoCandidates((c) => { c.redact_terms = ['ProjectFalcon', 'TICKET-']; });
  const r = ingestFit(cfg, db, [
    fit(1, 90, { why: 'Like ProjectFalcon work (TICKET-123)', reviewer: { agree: false, score: 65, note: 'years gap' } }),
    fit(2, 85),
    fit(99, 80),
    { ...fit(2, 85), score: 150 },
  ], NOW);
  assert.equal(r.match, 1);
  assert.equal(r.weak, 1);
  assert.deepEqual(r.rejected, ['99: not a candidate', '2: score']);
  const tesco = db.prepare('SELECT status, fit_score, fit_json FROM jobs WHERE id = 1').get() as any;
  assert.equal(tesco.status, 'weak');
  assert.equal(tesco.fit_score, 65);
  assert.equal(JSON.parse(tesco.fit_json).why, 'Like [internal] work ([internal])');
});

test('pending, decide, sheet plan fills an empty company row or appends, ack marks synced', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 88)], NOW);
  assert.deepEqual(pendingMatches(cfg, db).map((m) => m.id), [2, 1]);
  decide(db, 1, 'approve', null, NOW);
  decide(db, 2, 'approve', 'Java full stack', NOW);
  assert.throws(() => decide(db, 3, 'approve', null), /no job/);
  const rows = [
    ['Atlassian', 'Product MNC', '', 'Bengaluru / remote', '', '', '', 'To apply', '', '', 'Has a values round'],
    ['Tesco', 'GCC / bank', '', 'Bengaluru', '', '', '', 'To apply'],
  ];
  const plan = planSheet(cfg, db, rows);
  assert.deepEqual(plan.jobIds, [1, 2]);
  assert.deepEqual(plan.ops.map((o) => o.range), ["'MNC Pipeline'!C6", "'MNC Pipeline'!E6", "'MNC Pipeline'!K6", "'MNC Pipeline'!A7:K7"]);
  assert.equal(plan.ops[0]!.values[0]![0], '=HYPERLINK("https://to.indeed.com/tesco","SDE II")');
  assert.equal(plan.ops[2]!.values[0]![0], 'Fit 80. Gaps: Kafka. Salary unverified. Posted 2026-10-21.');
  assert.deepEqual(plan.ops[3]!.values[0]!.slice(0, 5), ['Mastercard', 'GCC / bank', '=HYPERLINK("https://to.indeed.com/mc","Software Engineer II")', 'Bengaluru, Karnataka', 'Indeed']);
  assert.equal(ackSheet(db, plan), 2);
  assert.equal(ackSheet(db, plan), 0);
  // A role already in the sheet is not written twice.
  const again = planSheet(cfg, db, [['Tesco', '', 'SDE II']]);
  assert.equal(again.ops.length, 0);
});

test('roleCell escapes quotes', () => {
  assert.equal(roleCell({ url: 'https://x/?a="b"', title: 'SDE "2"' }), '=HYPERLINK("https://x/?a=""b""","SDE ""2""")');
});

test('scrub handles word terms and prefix terms', () => {
  assert.equal(scrub({ redact_terms: ['Falcon', 'TICKET-'] }, 'falcon TICKET-42 falconry'), '[internal] [internal] falconry');
  assert.equal(scrub({ redact_terms: [] }, 'x'), 'x');
});

test('report lists matches with links and the night summary', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 60)], NOW);
  const md = renderReport(cfg, db, '2026-10-29', { lines: ['gate: 2 candidates'] });
  assert.match(md, /## \[SDE II\]\(https:\/\/to.indeed.com\/tesco\) at Tesco/);
  assert.match(md, /fit \*\*80\*\* \| salary unverified/);
  assert.doesNotMatch(md, /Mastercard/);
  assert.match(md, /- gate: 2 candidates/);
});

test('buildPlan rotates careers pages, oldest first, only after markCareers', () => {
  const cfg = testConfig((c) => { c.search.careers_pages = { A: 'https://a', B: 'https://b', C: 'https://c' }; c.search.careers_pages_per_night = 2; });
  const p = buildPlan(cfg, NOW);
  assert.equal(p.searches.length, cfg.search.queries.length * (cfg.search.cities.length + 1));
  assert.deepEqual(p.careers.map((c) => c.company), ['A', 'B']);
  assert.equal(p.my_years, 2);
  assert.ok(p.web.some((w) => w.url === 'https://www.naukri.com/software-engineer-jobs-in-bengaluru?experience=2'));
  assert.ok(p.web.some((w) => w.url.includes('instahyre.com/search-jobs/?skills=Node.js&locations=Gurgaon&years=2')));
  assert.deepEqual(buildPlan(cfg, NOW).careers.map((c) => c.company), ['A', 'B']);
  markCareers(cfg, ['A', 'B'], NOW);
  assert.deepEqual(buildPlan(cfg, NOW).careers.map((c) => c.company)[0], 'C');
});

test('run steps: plan, gate, fit, report', async () => {
  const { cfg, db } = await twoCandidates();
  db.exec("UPDATE jobs SET status = 'new'");
  buildPlan(cfg, NOW);
  note(cfg, 'scout: 2 new postings', NOW);
  const g = gateStep(cfg, db, NOW);
  assert.equal(g.toJudge, 2);
  const cands = JSON.parse(readFileSync(g.candidatesFile, 'utf8')) as { jobId: number }[];
  writeFileSync(join(paths(cfg).run, 'fit-reviewed-1.json'), JSON.stringify([fit(cands[0]!.jobId, 82)]));
  const f = fitStep(cfg, db, NOW);
  assert.equal(f.match, 1);
  assert.equal(f.unscored, 1);
  const r = reportStep(cfg, db, NOW);
  assert.ok(existsSync(r.file));
  assert.match(r.report, /- scout: 2 new postings\n- gate: 2 candidates\n- fit: 1 matches, 0 weak; 1 candidate\(s\) not scored/);
  assert.match(r.report, /career profile/);
});

test('sheet: a job without a usable link is never written; a search-link placeholder row is filled in place', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 88)], NOW);
  decide(db, 1, 'approve', null, NOW);
  decide(db, 2, 'approve', null, NOW);
  db.prepare("UPDATE jobs SET url = 'not a link' WHERE id = 2").run();
  const plan = planSheet(cfg, db, [['Tesco', 'GCC / bank', FIND_ROLES, 'Bengaluru', '', '', '', 'To apply']]);
  assert.deepEqual(plan.noLink, [2]);
  assert.deepEqual(plan.jobIds, [1]);
  assert.equal(plan.ops[0]!.range, "'MNC Pipeline'!C5");
  assert.equal(ackSheet(db, plan), 1);
  assert.equal((db.prepare('SELECT status FROM jobs WHERE id = 2').get() as any).status, 'approved');
  assert.equal(companyJobsUrl(cfg, "Lowe's"), 'https://www.linkedin.com/jobs/search?keywords=Lowe\'s%20software%20engineer&location=India&f_E=2%2C3&f_TPR=r2592000');
});

test('linkFixOps gives every company row without a link the company search link, keeping its text', () => {
  const cfg = testConfig();
  const ops = linkFixOps(cfg, [
    { row: 5, company: 'Atlassian', role: '', link: null },
    { row: 6, company: 'Genesys', role: 'Software Engineer (2+ yrs)', link: null },
    { row: 7, company: 'Cisco', role: 'Software Engineer', link: 'https://to.indeed.com/x' },
    { row: 8, company: '', role: '', link: null },
  ]);
  assert.deepEqual(ops.map((o) => o.range), ["'MNC Pipeline'!C5", "'MNC Pipeline'!C6"]);
  assert.equal(ops[0]!.values[0]![0], `=HYPERLINK("${companyJobsUrl(cfg, 'Atlassian')}","${FIND_ROLES}")`);
  assert.match(ops[1]!.values[0]![0]!, /,"Software Engineer \(2\+ yrs\)"\)$/);
});
