import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nudges, referralsFrom, scorecard } from '../src/tracker.ts';

const row = (company: string, appliedOn: string, stage: string, action: string, due: string) => [
  company,
  'Tier',
  'Role',
  'City',
  'LinkedIn',
  '',
  appliedOn,
  stage,
  action,
  due,
  'notes',
];

const rows = [
  row('Deloitte', '14 Dec 2026', 'Applied', 'Check status', '22 Dec 2026'),
  row('Postman', '10 Dec 2026', 'Applied', 'Check status', '15 Dec 2026'),
  row('Cisco', '', 'To review', 'Review; ask for a referral', '17 Dec 2026'),
  row('Old Co', '01 Dec 2026', 'Rejected', 'Check status', '08 Dec 2026'),
  ['', '', '', '', '', '', '', '', '', '', ''],
];

test('nudges lists follow-ups due today or overdue, oldest first, and skips closed rows', () => {
  assert.deepEqual(nudges(rows, 5, '2026-12-22'), [
    { row: 6, company: 'Postman', role: 'Role', action: 'Check status', due: '2026-12-15' },
    { row: 7, company: 'Cisco', role: 'Role', action: 'Review; ask for a referral', due: '2026-12-17' },
    { row: 5, company: 'Deloitte', role: 'Role', action: 'Check status', due: '2026-12-22' },
  ]);
  assert.deepEqual(nudges(rows, 5, '2026-12-14'), []);
});

test('scorecard counts the week ending today', () => {
  const referrals = [
    ['Asha', 'Postman', 'PDEU alumni', '', '', '18 Dec 2026'],
    ['Ravi', 'Cisco', '', '', '', ''],
  ];
  assert.deepEqual(scorecard(rows, referrals, '2026-12-20'), {
    week: '2026-12-14 to 2026-12-20',
    appliedThisWeek: 1,
    appliedTotal: 3,
    target: 90,
    referralsAskedThisWeek: 1,
    stages: { Applied: 2, 'To review': 1, Rejected: 1 },
  });
  assert.deepEqual(referralsFrom(referrals), [
    { name: 'Asha', company: 'Postman', how: 'PDEU alumni' },
    { name: 'Ravi', company: 'Cisco', how: '' },
  ]);
});
