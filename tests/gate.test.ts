import assert from 'node:assert/strict';
import { test } from 'node:test';
import { companyType, mncOf, parseEmployees, upsertCompanies, companiesDue, seedFromSheet } from '../src/companies.ts';
import { locationProblem, runGate, salaryMaxLpa, titleProblem, yearsProblem } from '../src/gate.ts';
import { ingestPostings } from '../src/normalize.ts';
import { memDb, NOW, okLink, posting, testConfig } from './helpers.ts';

test('titleProblem', () => {
  assert.equal(titleProblem('Software Engineer II - Full Stack - Java, React'), null);
  assert.equal(titleProblem('SDE 2 Backend'), null);
  assert.equal(titleProblem('Software Development Engineer 1'), null);
  assert.match(titleProblem('Senior Software Engineer')!, /senior/);
  assert.match(titleProblem('Sr. Java Developer')!, /senior/);
  assert.match(titleProblem('Tech Lead, Payments')!, /senior/);
  assert.match(titleProblem('Software Engineer III')!, /senior/);
  assert.match(titleProblem('SDE-3')!, /senior/);
  assert.match(titleProblem('AVP Engineering')!, /senior/);
  assert.match(titleProblem('Software Engineering Intern')!, /intern/);
  assert.match(titleProblem('Business Analyst')!, /not a software/);
});

test('yearsProblem: the strictest requirement must not exceed my experience', () => {
  const cfg = testConfig(); // experience_since 2024-11 -> 2 years at NOW
  assert.equal(yearsProblem(cfg, 'Looking for 2-4 years of experience', NOW), null);
  assert.match(yearsProblem(cfg, '3-5 years of experience', NOW)!, /asks 3\+ years \(I have 2\)/);
  assert.equal(yearsProblem(cfg, '3-5 years of experience', new Date('2027-11-01T00:00:00Z')), null);
  assert.equal(yearsProblem(cfg, '1 to 3 yrs in Node.js'), null);
  assert.equal(yearsProblem(cfg, 'No years mentioned'), null);
  assert.match(yearsProblem(cfg, '6+ years of experience in Java; 2+ years of React')!, /6\+/);
  assert.match(yearsProblem(cfg, 'Minimum 5 years experience')!, /5\+/);
  assert.match(yearsProblem(cfg, '0-1 years, freshers welcome')!, /fresher/);
  assert.equal(yearsProblem(cfg, 'Founded 120 years ago. Needs 2+ years.', NOW), null);
  assert.match(yearsProblem(cfg, '1-3 Yrs', NOW) ?? 'ok', /ok/);
});

test('locationProblem: cities, remote open to India, US-only remote', () => {
  const cfg = testConfig();
  assert.equal(locationProblem(cfg, 'Hyderabad, Telangana', ''), null);
  assert.match(locationProblem(cfg, 'Chennai', '')!, /not in my cities/);
  assert.equal(locationProblem(cfg, 'Remote', 'Work from anywhere in India'), null);
  assert.match(locationProblem(cfg, 'Remote - US', '')!, /authorization/);
  assert.match(locationProblem(cfg, 'Remote', 'Candidates must be authorized to work in the United States')!, /authorization/);
  assert.match(locationProblem(testConfig((c) => { c.search.include_remote = false; }), 'Remote', '')!, /off/);
});

test('salaryMaxLpa', () => {
  assert.equal(salaryMaxLpa('₹12,00,000 - ₹18,00,000 a year'), 18);
  assert.equal(salaryMaxLpa('8-10 LPA'), 10);
  assert.equal(salaryMaxLpa('₹90,000 a month'), 10.8);
  assert.equal(salaryMaxLpa('Competitive'), null);
  assert.equal(salaryMaxLpa(null), null);
});

test('mncOf: overrides, foreign HQ by size, Indian listed and big', () => {
  const cfg = testConfig((c) => { c.filters.mnc_overrides = { Increff: false }; });
  const co = (name: string, hq: string | null, employees: number | null, listed: number | null = null) => ({ name, hq_country: hq, employees, listed });
  assert.equal(mncOf(cfg, co('Telstra', 'AU', 10000)), true);
  assert.equal(mncOf(cfg, co('Tiny GmbH', 'DE', 50)), false);
  assert.equal(mncOf(cfg, co('Infosys', 'IN', 300000, 1)), true);
  assert.equal(mncOf(cfg, co('Startup', 'IN', 400, 0)), false);
  assert.equal(mncOf(cfg, co('Increff', 'IN', 500000, 1)), false);
  assert.equal(mncOf(cfg, co('Unknown', null, null)), null);
  assert.equal(parseEmployees('10,000+'), 10000);
  assert.equal(parseEmployees('1,001 to 5,000'), 1001);
});

async function setup(over?: (c: Record<string, any>) => void) {
  const cfg = testConfig(over);
  const db = memDb();
  await ingestPostings(cfg, db, [
    posting({ company: 'Telstra', jdText: '6+ years of experience in Java. '.repeat(10) }),
    posting({ company: 'Tesco', title: 'SDE II', jdText: 'Tesco 2-4 years Java role. '.repeat(10) }),
    posting({ company: 'Nagarro', title: 'Software Engineer', jdText: 'Nagarro 2+ years. '.repeat(20) }),
    posting({ company: 'LowPay', title: 'Software Engineer', jdText: 'LowPay 2+ years. '.repeat(20) }),
    posting({ company: 'GrumpyCo', title: 'Software Engineer', jdText: 'GrumpyCo 2+ years. '.repeat(20) }),
    posting({ company: 'PostedPay', title: 'Software Engineer', salaryText: '₹14,00,000 - ₹20,00,000 a year', jdText: 'PostedPay 2+ years. '.repeat(20) }),
    posting({ company: 'NotCached', title: 'Software Engineer', jdText: 'NotCached 2+ years. '.repeat(20) }),
  ], okLink, NOW);
  const big = { hqCountry: 'GB', employees: '10,000+', ratingOverall: 4, ratingWlb: 4 };
  upsertCompanies(cfg, db, [
    { name: 'Telstra', ...big, hqCountry: 'AU' },
    { name: 'Tesco', ...big, salaryAvgLpa: 20 },
    { name: 'Nagarro', ...big, hqCountry: 'DE' },
    { name: 'LowPay', ...big, salaryAvgLpa: 9 },
    { name: 'GrumpyCo', ...big, ratingWlb: 3.1 },
    { name: 'PostedPay', ...big },
  ], NOW);
  return { cfg, db };
}

test('runGate applies every rule and leaves uncached companies for later', async () => {
  const { cfg, db } = await setup();
  const r = runGate(cfg, db, NOW);
  assert.equal(r.candidates, 2);
  assert.equal(r.waiting, 1);
  const rows = Object.fromEntries(db.prepare('SELECT company, status, reason, flags FROM jobs').all().map((x: any) => [x.company, x]));
  assert.equal(rows.Telstra.reason, 'asks 6+ years (I have 2)');
  assert.equal(rows.Tesco.status, 'candidate');
  assert.deepEqual(JSON.parse(rows.Tesco.flags), ['salary unverified']);
  assert.match(rows.Nagarro.reason, /my note/);
  assert.match(rows.LowPay.reason, /all-levels average 9/);
  assert.match(rows.GrumpyCo.reason, /work-life balance/);
  assert.equal(rows.PostedPay.status, 'candidate');
  assert.deepEqual(JSON.parse(rows.PostedPay.flags), []);
  assert.equal(rows.NotCached.status, 'new');
});

test('a company from my Sheet with no Indeed ratings is flagged, not filtered', async () => {
  const cfg = testConfig();
  const db = memDb();
  await ingestPostings(cfg, db, [posting({ company: 'Tesco', title: 'SDE II' })], okLink, NOW);
  seedFromSheet(cfg, db, [{ company: 'Tesco', tier: 'GCC / bank' }]);
  upsertCompanies(cfg, db, [{ name: 'Tesco', hqCountry: 'GB', employees: '10,000+' }], NOW);
  assert.equal(runGate(cfg, db, NOW).candidates, 1);
  assert.deepEqual(JSON.parse((db.prepare('SELECT flags FROM jobs').get() as any).flags), ['salary unverified', 'ratings unknown']);
});

test('companies: sheet pin survives refresh; due list respects the refresh window', async () => {
  const cfg = testConfig();
  const db = memDb();
  seedFromSheet(cfg, db, [{ company: 'Sarvam AI', tier: 'Product MNC' }]);
  assert.deepEqual(companiesDue(cfg, db, ['Sarvam AI', 'Sarvam AI Pvt Ltd'], NOW), ['Sarvam AI']);
  upsertCompanies(cfg, db, [{ name: 'Sarvam AI', hqCountry: 'IN', employees: 300, listed: false, tier: 'Remote US' }], NOW);
  const row = db.prepare('SELECT mnc, tier FROM companies').get() as any;
  assert.deepEqual({ ...row }, { mnc: 1, tier: 'Product MNC' });
  assert.deepEqual(companiesDue(cfg, db, ['Sarvam AI'], NOW), []);
  assert.deepEqual(companiesDue(cfg, db, ['Sarvam AI'], new Date(NOW.getTime() + 31 * 86_400_000)), ['Sarvam AI']);
});

test('companyType: MNC, Indian product, funded startup, early startup, services, unknown', () => {
  const cfg = testConfig();
  const co = (o: Record<string, unknown>) => ({ name: 'X', hq_country: null, employees: null, listed: null, business_model: null, funding_stage: null, pinned: 0, tier: null, ...o }) as any;
  assert.equal(companyType(cfg, co({ hq_country: 'US', employees: 10000 })), 'mnc');
  assert.equal(companyType(cfg, co({ hq_country: 'US', employees: 10000, business_model: 'services' })), 'it_services');
  assert.equal(companyType(cfg, co({ hq_country: 'IN', employees: 3000, business_model: 'product', funding_stage: 'd+' })), 'indian_product');
  assert.equal(companyType(cfg, co({ hq_country: 'IN', employees: 400, business_model: 'product', funding_stage: 'listed' })), 'indian_product');
  assert.equal(companyType(cfg, co({ hq_country: 'IN', employees: 300, business_model: 'product', funding_stage: 'b' })), 'funded_startup');
  assert.equal(companyType(cfg, co({ hq_country: 'US', employees: 250, business_model: 'product', funding_stage: 'c' })), 'funded_startup');
  assert.equal(companyType(cfg, co({ hq_country: 'IN', employees: 40, business_model: 'product', funding_stage: 'a' })), 'early_startup');
  assert.equal(companyType(cfg, co({ hq_country: 'IN', employees: 60, business_model: 'product', funding_stage: 'b' })), null);
  assert.equal(companyType(cfg, co({ hq_country: 'IN', employees: 300 })), null);
  assert.equal(companyType(cfg, co({ pinned: 1, tier: 'Funded startup' })), 'funded_startup');
  assert.equal(companyType(cfg, co({ pinned: 1, tier: 'GCC / bank' })), 'mnc');
});

test('runGate accepts wanted non-MNC types and flags them; others are filtered', async () => {
  const cfg = testConfig();
  const db = memDb();
  await ingestPostings(cfg, db, [
    posting({ company: 'Razorpay', title: 'SDE II' }),
    posting({ company: 'Tinyco', title: 'SDE II' }),
    posting({ company: 'Outsourceco', title: 'Software Engineer' }),
  ], okLink, NOW);
  const good = { ratingOverall: 4, ratingWlb: 4, salaryAvgLpa: 20 };
  upsertCompanies(cfg, db, [
    { name: 'Razorpay', hqCountry: 'IN', employees: '1,001 to 5,000', businessModel: 'product', fundingStage: 'd+', ...good },
    { name: 'Tinyco', hqCountry: 'IN', employees: '11 to 50', businessModel: 'product', fundingStage: 'seed', ...good },
    { name: 'Outsourceco', hqCountry: 'IN', employees: '10,000+', listed: true, businessModel: 'services', ...good },
  ], NOW);
  runGate(cfg, db, NOW);
  const rows = Object.fromEntries(db.prepare('SELECT company, status, reason, flags FROM jobs').all().map((x: any) => [x.company, x]));
  assert.equal(rows.Razorpay.status, 'candidate');
  assert.deepEqual(JSON.parse(rows.Razorpay.flags), ['indian product', 'salary unverified']);
  assert.equal(rows.Tinyco.reason, 'company type early_startup not wanted');
  assert.equal(rows.Outsourceco.reason, 'company type it_services not wanted');
});

test('an old database gets the new company columns', () => {
  const db = memDb();
  const cols = (db.prepare('PRAGMA table_info(companies)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('business_model') && cols.includes('funding_stage'));
});
