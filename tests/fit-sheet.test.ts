import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { upsertCompanies } from '../src/companies.ts';
import { decide, ingestFit, pendingMatches, type FitResult } from '../src/fit.ts';
import { runGate } from '../src/gate.ts';
import { ingestPostings } from '../src/normalize.ts';
import { renderReport } from '../src/report.ts';
import { buildPlan, nightly, paths, type Exec } from '../src/routine.ts';
import { scrub } from '../src/scrub.ts';
import { ackSheet, planSheet, roleCell } from '../src/sheet.ts';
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

test('buildPlan rotates careers pages, oldest first', () => {
  const cfg = testConfig((c) => { c.search.careers_pages = { A: 'https://a', B: 'https://b', C: 'https://c' }; c.search.careers_pages_per_night = 2; });
  const p = buildPlan(cfg, NOW);
  assert.equal(p.searches.length, cfg.search.queries.length * (cfg.search.cities.length + 1));
  assert.deepEqual(p.careers.map((c) => c.company), ['A', 'B']);
});

test('nightly runs scout, gate, judge and writes the report', async () => {
  const { cfg, db } = await twoCandidates();
  // Candidates already exist from the gate; reset them to "new" so the nightly gate sees them.
  db.exec("UPDATE jobs SET status = 'new'");
  const calls: string[] = [];
  const exec: Exec = (cmd, args) => {
    const skill = args[1]!;
    calls.push(`${cmd} ${skill}`);
    if (skill.endsWith(':judge')) {
      const cands = JSON.parse(readFileSync(join(paths(cfg).run, 'candidates.json'), 'utf8')) as { jobId: number }[];
      writeFileSync(join(paths(cfg).run, 'fit-reviewed-1.json'), JSON.stringify(cands.map((c) => fit(c.jobId, 82))));
    }
    return { code: 0, stdout: 'done: 2 postings', stderr: '' };
  };
  const notes: string[] = [];
  const r = nightly(cfg, db, { exec, now: NOW, notify: (_t, x) => notes.push(x) });
  assert.deepEqual(calls, ['claude /job-hunt-agent:scout', 'claude /job-hunt-agent:judge']);
  assert.match(r.lines.join('\n'), /fit: 2 matches, 0 weak/);
  assert.ok(existsSync(join(paths(cfg).reports, '2026-10-29.md')));
  assert.match(notes[0]!, /2 match/);
  assert.match(r.lines.at(-1)!, /career profile/);
});
