import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ingestFit } from '../src/fit.ts';
import { ATS_KINDS } from '../src/boards.ts';
import {
  ackSheet,
  companyJobsUrl,
  FIND_ROLES,
  linkFixOps,
  plain,
  planSheet,
  roleCell,
  SOURCE,
  sourceName,
} from '../src/sheet.ts';
import { fit, NOW, testConfig, twoCandidates } from './helpers.ts';

test('roleCell escapes quotes', () => {
  assert.equal(roleCell({ url: 'https://x/?a="b"', title: 'SDE "2"' }), '=HYPERLINK("https://x/?a=""b""","SDE ""2""")');
});

test('plain: scraped text cannot become a Sheet formula', () => {
  assert.equal(plain('=IMPORTXML("http://x")'), `'=IMPORTXML("http://x")`);
  assert.equal(plain('+91 Labs'), `'+91 Labs`);
  assert.equal(plain('@corp'), `'@corp`);
  assert.equal(plain('Telstra'), 'Telstra');
});

test('sheet: a job without a usable link is never written; a search-link placeholder row is filled in place', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 88)], NOW);
  db.prepare("UPDATE jobs SET url = 'not a link' WHERE id = 2").run();
  const plan = planSheet(cfg, db, [['Tesco', 'GCC / bank', FIND_ROLES, 'Bengaluru', '', '', '', 'To apply']]);
  assert.deepEqual(plan.noLink, [2]);
  assert.deepEqual(plan.jobIds, [1]);
  assert.equal(plan.ops[0]!.range, "'MNC Pipeline'!C5");
  assert.equal(ackSheet(db, plan), 1);
  assert.equal((db.prepare('SELECT status FROM jobs WHERE id = 2').get() as any).status, 'match');
  assert.equal(
    companyJobsUrl(cfg, "Lowe's"),
    "https://www.linkedin.com/jobs/search?keywords=Lowe's%20software%20engineer&location=India&f_E=2%2C3&f_TPR=r2592000",
  );
  assert.match(
    companyJobsUrl(
      testConfig((rawConfig) => {
        rawConfig.search.country = 'US';
      }),
      'Acme',
    ),
    /&location=United%20States&/,
  );
});

test('linkFixOps gives every company row without a link the company search link, keeping its text', () => {
  const cfg = testConfig();
  const ops = linkFixOps(cfg, [
    { row: 5, company: 'Atlassian', role: '', link: null },
    { row: 6, company: 'Genesys', role: 'Software Engineer (2+ yrs)', link: null },
    { row: 7, company: 'Cisco', role: 'Software Engineer', link: 'https://to.indeed.com/x' },
    { row: 8, company: '', role: '', link: null },
  ]);
  assert.deepEqual(
    ops.map((op) => op.range),
    ["'MNC Pipeline'!C5", "'MNC Pipeline'!C6"],
  );
  assert.equal(ops[0]!.values[0]![0], `=HYPERLINK("${companyJobsUrl(cfg, 'Atlassian')}","${FIND_ROLES}")`);
  assert.match(ops[1]!.values[0]![0]!, /,"Software Engineer \(2\+ yrs\)"\)$/);
});

test('every job source has its own specific Sheet Source value; "Career page" is only for company careers sites', () => {
  const cfg = testConfig();
  const sources = ['indeed', ...ATS_KINDS, ...(cfg.web ?? []).map((webSource) => webSource.source)];
  for (const source of sources) {
    assert.ok(SOURCE[source], `no Sheet Source value for "${source}": add its specific name to SOURCE`);
    assert.notEqual(SOURCE[source], 'Career page', `"${source}" needs its own name, not "Career page"`);
  }
  assert.deepEqual(
    [SOURCE.wellfound, SOURCE.greenhouse, SOURCE.lever, SOURCE.workday],
    ['Wellfound', 'Greenhouse', 'Lever', 'Workday'],
  );
  assert.equal(SOURCE.careers, 'Career page');
  assert.equal(sourceName('ashby'), 'Ashby'); // a source not listed yet still gets its own name
});

test('the plan writes the specific Source of each job and lists the values, so the dropdown can be updated first', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 88)], NOW);
  db.prepare("UPDATE jobs SET source = 'greenhouse' WHERE id = 1").run();
  db.prepare("UPDATE jobs SET source = 'ashby' WHERE id = 2").run(); // a site the code has no name for yet
  const plan = planSheet(cfg, db, [['Tesco', 'GCC / bank', '', 'Bengaluru']]);
  assert.deepEqual(plan.ops.find((op) => op.range.endsWith('!E5'))!.values, [['Greenhouse']]); // filled in place
  assert.equal(plan.ops.find((op) => op.range.includes('!A6:'))!.values[0]![4], 'Ashby'); // new row
  assert.deepEqual(plan.sources, ['Ashby', 'Greenhouse']); // best fit first
});

test('a contact at the company goes in Notes and becomes the next action; lead-with points go in Notes', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(2, 88, { leadWith: ['Spring Boot service'] })], NOW);
  const plan = planSheet(cfg, db, [], NOW, [{ name: 'Asha', company: 'Mastercard India', how: 'PDEU alumni' }]);
  const values = plan.ops[0]!.values[0]!;
  assert.equal(values[8], 'Ask Asha for a referral');
  assert.match(values[10]!, /Lead with: Spring Boot service\. Referral: Asha \(PDEU alumni\)\./);
});
