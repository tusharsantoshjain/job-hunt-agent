import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isMnc, manualPayLpa, mncOf } from '../src/companies.ts';
import { parseConfig, REPO } from '../src/config.ts';
import { yearsProblem } from '../src/gate.ts';
import { plain } from '../src/sheet.ts';
import { NOW, testConfig } from './helpers.ts';

test('per-company config matches by company key, not the raw name', () => {
  const cfg = testConfig((c) => {
    c.filters.mnc_overrides = { Increff: false, 'Acme Corp': true };
    c.filters.salary_2y_lpa = { Nagarro: 8.5 };
  });
  const row = (name: string, mnc: number | null) => ({ name, mnc });
  assert.equal(isMnc(cfg, row('Increff Technologies Pvt Ltd', 1)), false);
  assert.equal(isMnc(cfg, row('ACME corporation', null)), true);
  assert.equal(isMnc(cfg, row('Telstra', 1)), true);
  assert.equal(isMnc(cfg, row('Unknown', null)), null);
  assert.equal(mncOf(cfg, { name: 'increff private limited', hq_country: 'IN', employees: 500000, listed: 1 }), false);
  assert.equal(manualPayLpa(cfg, 'Nagarro Software Pvt Ltd'), null); // "software" is not a suffix: a different key
  assert.equal(manualPayLpa(cfg, 'NAGARRO Pvt. Ltd.'), 8.5);
});

test('yearsProblem ignores optional asks and non-experience years', () => {
  const cfg = testConfig(); // 2 years at NOW
  assert.equal(yearsProblem(cfg, 'Requirements:\n- 2+ years Java\n\n**Preferred Qualifications**\n- 5+ years in fintech', NOW), null);
  assert.equal(yearsProblem(cfg, 'Must have 2 years of Node. Nice to have: 6+ years of Kafka.', NOW), null);
  assert.equal(yearsProblem(cfg, '2+ years required, 5+ years preferred', NOW), null);
  assert.equal(yearsProblem(cfg, 'We have 12 years of history. You bring 1-3 years.', NOW), null);
  assert.equal(yearsProblem(cfg, 'Founded 10 years ago; 2-4 yrs needed', NOW), null);
  // A later required section closes the optional one.
  assert.match(yearsProblem(cfg, 'Nice to have:\n- 6 years Go\n\n**Requirements**\n- 5+ years Java', NOW)!, /asks 5\+/);
  // Unchanged: the strictest required ask still decides.
  assert.match(yearsProblem(cfg, '6+ years of experience in Java; 2+ years of React', NOW)!, /6\+/);
});

test('plain: scraped text cannot become a Sheet formula', () => {
  assert.equal(plain('=IMPORTXML("http://x")'), `'=IMPORTXML("http://x")`);
  assert.equal(plain('+91 Labs'), `'+91 Labs`);
  assert.equal(plain('@corp'), `'@corp`);
  assert.equal(plain('Telstra'), 'Telstra');
});

test('parseConfig rejects bad values with every problem listed', () => {
  const raw = (over: (c: any) => void) => { const c = JSON.parse(JSON.stringify(testConfig())); over(c); return c; };
  assert.throws(() => parseConfig(raw((c) => { c.search.queries = ['ok', '']; })), /search.queries/);
  assert.throws(() => parseConfig(raw((c) => { c.filters.experience_since = '2024-13'; })), /experience_since/);
  assert.throws(() => parseConfig(raw((c) => { c.fit.min_score = 170; c.fit.max_matches_per_night = 0; })), /min_score[\s\S]*max_matches_per_night/);
  assert.throws(() => parseConfig(raw((c) => { c.web = [{ source: 'x', url: 'http://no-q', terms: [] }]; })), /web\[0\]/);
  assert.doesNotThrow(() => parseConfig(raw(() => {})));
});

test('cli: decide rejects a non-numeric job id', () => {
  // A throwaway config so the CLI opens a temp database, never data/jobs.db.
  const cfg = testConfig();
  const file = join(cfg.data_dir, '..', 'config.json');
  writeFileSync(file, JSON.stringify(cfg));
  const r = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', join(REPO, 'src', 'cli.ts'), 'decide', 'abc', 'approve'], {
    encoding: 'utf8', env: { ...process.env, JHA_CONFIG: file },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: decide/);
});
