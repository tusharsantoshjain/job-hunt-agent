import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  companiesDue,
  companyType,
  isMnc,
  manualPayLpa,
  mncOf,
  parseEmployees,
  seedFromSheet,
  upsertCompanies,
} from '../src/companies.ts';
import { memDb, NOW, testConfig } from './helpers.ts';

test('mncOf: overrides, foreign HQ by size, Indian listed and big', () => {
  const cfg = testConfig((c) => {
    c.filters.mnc_overrides = { Increff: false };
  });
  const co = (name: string, hq: string | null, employees: number | null, listed: number | null = null) => ({
    name,
    hq_country: hq,
    employees,
    listed,
  });
  assert.equal(mncOf(cfg, co('Telstra', 'AU', 10000)), true);
  assert.equal(mncOf(cfg, co('Tiny GmbH', 'DE', 50)), false);
  assert.equal(mncOf(cfg, co('Infosys', 'IN', 300000, 1)), true);
  assert.equal(mncOf(cfg, co('Startup', 'IN', 400, 0)), false);
  assert.equal(mncOf(cfg, co('Increff', 'IN', 500000, 1)), false);
  assert.equal(mncOf(cfg, co('Unknown', null, null)), null);
  assert.equal(parseEmployees('10,000+'), 10000);
  assert.equal(parseEmployees('1,001 to 5,000'), 1001);
});

test('companies: sheet pin survives refresh; due list respects the refresh window', async () => {
  const cfg = testConfig();
  const db = memDb();
  seedFromSheet(cfg, db, [{ company: 'Sarvam AI', tier: 'Product MNC' }]);
  assert.deepEqual(companiesDue(cfg, db, ['Sarvam AI', 'Sarvam AI Pvt Ltd'], NOW), ['Sarvam AI']);
  upsertCompanies(
    cfg,
    db,
    [{ name: 'Sarvam AI', hqCountry: 'IN', employees: 300, listed: false, tier: 'Remote US' }],
    NOW,
  );
  const row = db.prepare('SELECT mnc, tier FROM companies').get() as any;
  assert.deepEqual({ ...row }, { mnc: 1, tier: 'Product MNC' });
  assert.deepEqual(companiesDue(cfg, db, ['Sarvam AI'], NOW), []);
  assert.deepEqual(companiesDue(cfg, db, ['Sarvam AI'], new Date(NOW.getTime() + 31 * 86_400_000)), ['Sarvam AI']);
});

test('companyType: MNC, Indian product, funded startup, early startup, services, unknown', () => {
  const cfg = testConfig();
  const co = (o: Record<string, unknown>) =>
    ({
      name: 'X',
      hq_country: null,
      employees: null,
      listed: null,
      business_model: null,
      funding_stage: null,
      pinned: 0,
      tier: null,
      ...o,
    }) as any;
  assert.equal(companyType(cfg, co({ hq_country: 'US', employees: 10000 })), 'mnc');
  assert.equal(companyType(cfg, co({ hq_country: 'US', employees: 10000, business_model: 'services' })), 'it_services');
  assert.equal(
    companyType(cfg, co({ hq_country: 'IN', employees: 3000, business_model: 'product', funding_stage: 'd+' })),
    'indian_product',
  );
  assert.equal(
    companyType(cfg, co({ hq_country: 'IN', employees: 400, business_model: 'product', funding_stage: 'listed' })),
    'indian_product',
  );
  assert.equal(
    companyType(cfg, co({ hq_country: 'IN', employees: 300, business_model: 'product', funding_stage: 'b' })),
    'funded_startup',
  );
  assert.equal(
    companyType(cfg, co({ hq_country: 'US', employees: 250, business_model: 'product', funding_stage: 'c' })),
    'funded_startup',
  );
  assert.equal(
    companyType(cfg, co({ hq_country: 'IN', employees: 40, business_model: 'product', funding_stage: 'a' })),
    'early_startup',
  );
  assert.equal(
    companyType(cfg, co({ hq_country: 'IN', employees: 60, business_model: 'product', funding_stage: 'b' })),
    null,
  );
  assert.equal(companyType(cfg, co({ hq_country: 'IN', employees: 300 })), null);
  assert.equal(companyType(cfg, co({ pinned: 1, tier: 'Funded startup' })), 'funded_startup');
  assert.equal(companyType(cfg, co({ pinned: 1, tier: 'GCC / bank' })), 'mnc');
});

test('an old database gets the new company columns', () => {
  const db = memDb();
  const cols = (db.prepare('PRAGMA table_info(companies)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('business_model') && cols.includes('funding_stage'));
});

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

test('home country comes from search.country, not a hardcoded India', () => {
  const cfg = testConfig((c) => {
    c.search.country = 'US';
  });
  const co = (hq: string, employees: number, listed = 0) => ({ name: 'X', hq_country: hq, employees, listed });
  assert.equal(mncOf(cfg, co('IN', 10000)), true); // foreign HQ, big
  assert.equal(mncOf(cfg, co('US', 3000)), false); // home company, not listed
  assert.equal(
    companyType(cfg, { ...co('US', 3000), business_model: 'product', funding_stage: 'd+', pinned: 0, tier: null }),
    'indian_product',
  ); // home product company
});
