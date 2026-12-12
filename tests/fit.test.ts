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
  const plan = planSheet(cfg, db, rows);
  assert.deepEqual(plan.jobIds, [2, 1]);
  assert.deepEqual(plan.stages, ['To review']);
  assert.deepEqual(
    plan.ops.map((op) => op.range),
    ["'MNC Pipeline'!A7:K7", "'MNC Pipeline'!C6", "'MNC Pipeline'!E6", "'MNC Pipeline'!H6", "'MNC Pipeline'!K6"],
  );
  assert.deepEqual(plan.ops[0]!.values[0]!.slice(0, 5), [
    'Mastercard',
    'GCC / bank',
    '=HYPERLINK("https://to.indeed.com/mc","Software Engineer II")',
    'Bengaluru, Karnataka',
    'Indeed',
  ]);
  assert.equal(plan.ops[0]!.values[0]![7], 'To review');
  assert.equal(plan.ops[1]!.values[0]![0], '=HYPERLINK("https://to.indeed.com/tesco","SDE II")');
  assert.deepEqual(plan.ops[3]!.values, [['To review']]);
  assert.equal(
    plan.ops[4]!.values[0]![0],
    'Java heavy. Job id 1. Fit 80. Gaps: Kafka. Salary unverified. Posted 2026-10-21.',
  );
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
