import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ingestFit, pendingMatches } from '../src/fit.ts';
import { ackSheet, FIND_ROLES, planSheet } from '../src/sheet.ts';
import { fit, NOW, twoCandidates } from './helpers.ts';

test('ingestFit validates, uses the reviewer score and scrubs internal terms', async () => {
  const { cfg, db } = await twoCandidates((rawConfig) => {
    rawConfig.redact_terms = ['ProjectFalcon', 'TICKET-'];
  });
  const result = ingestFit(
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
  assert.equal(result.match, 1);
  assert.equal(result.weak, 1);
  assert.deepEqual(result.rejected, ['99: not a candidate', '2: score']);
  const tesco = db.prepare('SELECT status, fit_score, fit_json FROM jobs WHERE id = 1').get() as any;
  assert.equal(tesco.status, 'weak');
  assert.equal(tesco.fit_score, 65);
  assert.equal(JSON.parse(tesco.fit_json).why, 'Like [internal] work ([internal])');
});

test('sheet plan writes matches best first as "To review", fills a placeholder row, ack marks synced', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 88)], NOW);
  assert.deepEqual(
    pendingMatches(cfg, db).map((match) => match.id),
    [2, 1],
  );
  const rows = [
    ['Atlassian', 'Product MNC', '', 'Bengaluru / remote', '', '', '', 'To apply', '', '', 'Has a values round'],
    ['Tesco', 'GCC / bank', '', 'Bengaluru', '', '', '', 'To apply', '', '', 'Java heavy'],
  ];
  const plan = planSheet(cfg, db, rows, NOW);
  assert.deepEqual(plan.jobIds, [2, 1]);
  assert.deepEqual(plan.stages, ['To review']);
  assert.deepEqual(
    plan.ops.map((op) => op.range),
    [
      "'MNC Pipeline'!A7:L7",
      "'MNC Pipeline'!C6",
      "'MNC Pipeline'!E6",
      "'MNC Pipeline'!H6",
      "'MNC Pipeline'!I6:J6",
      "'MNC Pipeline'!K6",
      "'MNC Pipeline'!L6",
    ],
  );
  assert.deepEqual(plan.ops[0]!.values[0]!.slice(0, 5), [
    'Mastercard',
    'GCC / bank',
    '=HYPERLINK("https://to.indeed.com/mc","Software Engineer II")',
    'Bengaluru, Karnataka',
    'Indeed',
  ]);
  assert.deepEqual(plan.ops[0]!.values[0]!.slice(7, 10), ['To review', 'Review; ask for a referral', '30 Oct 2026']);
  assert.equal(plan.ops[1]!.values[0]![0], '=HYPERLINK("https://to.indeed.com/tesco","SDE II")');
  assert.deepEqual(plan.ops[3]!.values, [['To review']]);
  assert.deepEqual(plan.ops[4]!.values, [['Review; ask for a referral', '30 Oct 2026']]);
  assert.equal(plan.ops[5]!.values[0]![0], 'Java heavy. Job id 1. Fit 80. Gaps: Kafka. Posted 2026-10-21.');
  assert.deepEqual(plan.ops[6]!.values, [['not found']]);
  assert.equal(ackSheet(db, plan), 2);
  assert.equal(ackSheet(db, plan), 0);
  assert.equal(pendingMatches(cfg, db).length, 0);
});

test('sheet plan keeps a Stage I already moved, and never writes a role twice', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80)], NOW);
  const plan = planSheet(cfg, db, [['Tesco', 'GCC / bank', FIND_ROLES, 'Bengaluru', '', '', '', 'Referral asked']]);
  assert.ok(!plan.ops.some((op) => op.range.endsWith('!H5')));
  const again = planSheet(cfg, db, [['Tesco', '', 'SDE II']]);
  assert.equal(again.ops.length, 0);
  assert.deepEqual(again.alreadyThere, [1]);
});

test('at equal fit, a match with a posted salary comes before one without', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 80)], NOW);
  db.prepare(`UPDATE jobs SET flags = '["salary not found"]' WHERE id = 1`).run();
  db.prepare(`UPDATE jobs SET flags = '[]' WHERE id = 2`).run();
  assert.deepEqual(
    pendingMatches(cfg, db).map((match) => match.id),
    [2, 1],
  );
});
