import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, ingestFit, pendingMatches } from '../src/fit.ts';
import { renderReport } from '../src/report.ts';
import { scrub } from '../src/scrub.ts';
import { ackSheet, planSheet } from '../src/sheet.ts';
import { fit, NOW, twoCandidates } from './helpers.ts';

test('ingestFit validates, uses the reviewer score and scrubs internal terms', async () => {
  const { cfg, db } = await twoCandidates((c) => {
    c.redact_terms = ['ProjectFalcon', 'TICKET-'];
  });
  const r = ingestFit(
    cfg,
    db,
    [
      fit(1, 90, {
        why: 'Like ProjectFalcon work (TICKET-123)',
        reviewer: { agree: false, score: 65, note: 'years gap' },
      }),
      fit(2, 85),
      fit(99, 80),
      { ...fit(2, 85), score: 150 },
    ],
    NOW,
  );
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
  assert.deepEqual(
    pendingMatches(cfg, db).map((m) => m.id),
    [2, 1],
  );
  decide(db, 1, 'approve', null, NOW);
  decide(db, 2, 'approve', 'Java full stack', NOW);
  assert.throws(() => decide(db, 3, 'approve', null), /no job/);
  const rows = [
    ['Atlassian', 'Product MNC', '', 'Bengaluru / remote', '', '', '', 'To apply', '', '', 'Has a values round'],
    ['Tesco', 'GCC / bank', '', 'Bengaluru', '', '', '', 'To apply'],
  ];
  const plan = planSheet(cfg, db, rows);
  assert.deepEqual(plan.jobIds, [1, 2]);
  assert.deepEqual(
    plan.ops.map((o) => o.range),
    ["'MNC Pipeline'!C6", "'MNC Pipeline'!E6", "'MNC Pipeline'!K6", "'MNC Pipeline'!A7:K7"],
  );
  assert.equal(plan.ops[0]!.values[0]![0], '=HYPERLINK("https://to.indeed.com/tesco","SDE II")');
  assert.equal(plan.ops[2]!.values[0]![0], 'Fit 80. Gaps: Kafka. Salary unverified. Posted 2026-10-21.');
  assert.deepEqual(plan.ops[3]!.values[0]!.slice(0, 5), [
    'Mastercard',
    'GCC / bank',
    '=HYPERLINK("https://to.indeed.com/mc","Software Engineer II")',
    'Bengaluru, Karnataka',
    'Indeed',
  ]);
  assert.equal(ackSheet(db, plan), 2);
  assert.equal(ackSheet(db, plan), 0);
  // A role already in the sheet is not written twice.
  const again = planSheet(cfg, db, [['Tesco', '', 'SDE II']]);
  assert.equal(again.ops.length, 0);
});

test('scrub handles word terms and prefix terms', () => {
  assert.equal(
    scrub({ redact_terms: ['Falcon', 'TICKET-'] }, 'falcon TICKET-42 falconry'),
    '[internal] [internal] falconry',
  );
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

test('decide refuses unknown and unscored jobs and writes nothing for them', async () => {
  const { db } = await twoCandidates(); // both jobs are candidates, not scored
  assert.throws(() => decide(db, 99, 'approve', null), /no job 99/);
  assert.throws(() => decide(db, 1, 'approve', null), /is candidate; only scored jobs/);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM decisions').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT status FROM jobs WHERE id = 1').get() as { status: string }).status, 'candidate');
});
