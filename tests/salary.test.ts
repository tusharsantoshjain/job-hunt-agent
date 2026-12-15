import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDb } from '../src/db.ts';
import { candidatesFor } from '../src/fit.ts';
import { ingestSalaries, salaryDue } from '../src/salary.ts';
import { payBand } from '../src/sheet.ts';
import { getCompany, getJob } from '../src/db.ts';
import { NOW, twoCandidates } from './helpers.ts';

test('jobs with no pay evidence wait for a lookup; the bands settle them', async () => {
  const { cfg, db } = await twoCandidates();
  assert.deepEqual(JSON.parse(getJob(db, 1)!.flags), ['salary pending']);
  assert.equal(candidatesFor(cfg, db).length, 0);
  assert.deepEqual(salaryDue(cfg, db), [
    { name: 'Tesco', url: 'https://www.ambitionbox.com/salaries/tesco-salaries/software-engineer' },
    { name: 'Mastercard', url: 'https://www.ambitionbox.com/salaries/mastercard-salaries/software-engineer' },
  ]);

  const report = ingestSalaries(
    cfg,
    db,
    [
      {
        name: 'Tesco',
        low: 8,
        high: 10.5,
        url: 'https://www.ambitionbox.com/salaries/tesco-salaries/software-engineer',
      },
      { name: 'Mastercard', low: 14, high: 18, url: 'https://www.ambitionbox.com/x' },
      { name: 'Broken', low: 14, high: null, url: null },
    ],
    false,
    NOW,
  );
  assert.deepEqual(report, { saved: 2, invalid: 1, verified: 1, filtered: 1, notFound: 0, waiting: 0 });
  assert.equal(getJob(db, 1)!.status, 'filtered');
  assert.equal(getJob(db, 1)!.reason, '1-3 year pay band up to 10.5 LPA is under 12 LPA');
  assert.deepEqual(JSON.parse(getJob(db, 2)!.flags), []);
  assert.deepEqual(
    candidatesFor(cfg, db).map((candidate) => candidate.jobId),
    [2],
  );
  const mastercard = getCompany(db, 'mastercard');
  assert.equal(payBand(cfg, { salary_text: null }, mastercard), '14-18 LPA for 1-3 years (ambitionbox.com)');
  assert.equal(payBand(cfg, { salary_text: '₹15L - ₹20L / yr' }, mastercard), '₹15L - ₹20L / yr (posted)');
});

test('without a lookup, --rest-not-found lets the jobs go on, flagged', async () => {
  const { cfg, db } = await twoCandidates();
  const report = ingestSalaries(cfg, db, [], true, NOW);
  assert.equal(report.notFound, 2);
  assert.deepEqual(JSON.parse(getJob(db, 2)!.flags), ['salary not found']);
  assert.equal(candidatesFor(cfg, db).length, 2);
  assert.equal(payBand(cfg, { salary_text: null }, getCompany(db, 'tesco')), 'not found');
});

test('an older database gets the pay band columns on open', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'jha-')), 'old.db');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE companies (key TEXT PRIMARY KEY, name TEXT NOT NULL)');
  old.close();
  const db = openDb(file);
  const columns = (db.prepare('PRAGMA table_info(companies)').all() as { name: string }[]).map((column) => column.name);
  assert.ok(
    ['sde_salary_low', 'sde_salary_high', 'sde_salary_source', 'sde_salary_checked_at'].every((name) =>
      columns.includes(name),
    ),
  );
});
