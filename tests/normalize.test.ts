import assert from 'node:assert/strict';
import { test } from 'node:test';
import { upsertCompanies } from '../src/companies.ts';
import { cityOf, companyKey } from '../src/names.ts';
import { ingestPostings, parsePosted, prefilter } from '../src/normalize.ts';
import { memDb, NOW, okLink, posting, testConfig } from './helpers.ts';

test('parsePosted handles Indeed, short and ISO dates', () => {
  assert.equal(parsePosted('October 01, 2026'), '2026-10-01');
  assert.equal(parsePosted('1 Oct 2026'), '2026-10-01');
  assert.equal(parsePosted('2026-09-15T10:00:00Z'), '2026-09-15');
  assert.equal(parsePosted('3 days ago', NOW), '2026-10-26');
  assert.equal(parsePosted('3+ weeks ago', NOW), '2026-10-08');
  assert.equal(parsePosted('Today', NOW), '2026-10-29');
  assert.equal(parsePosted('Few days ago'), null);
  assert.equal(parsePosted(null), null);
});

test('companyKey strips suffixes and applies aliases', () => {
  const cfg = testConfig();
  assert.equal(companyKey(cfg, 'Thermo Fisher Scientific India Pvt. Ltd.'), 'thermo fisher scientific');
  assert.equal(companyKey(cfg, 'Telstra Business Technology Centre Perth South'), companyKey(cfg, 'Telstra'));
  assert.equal(companyKey(cfg, "Lowe's"), companyKey(cfg, 'Lowes'));
});

test('cityOf maps aliases and remote', () => {
  const cfg = testConfig();
  assert.equal(cityOf(cfg, 'Bangalore, Karnataka'), 'Bengaluru');
  assert.equal(cityOf(cfg, 'Gurgaon, Haryana'), 'Gurugram');
  assert.equal(cityOf(cfg, 'Remote'), 'remote');
  assert.equal(cityOf(cfg, 'Chennai, Tamil Nadu'), null);
});

test('ingest dedupes by key and by JD text, drops stale and dead', async () => {
  const cfg = testConfig();
  const db = memDb();
  const jd = 'Unique description for the Tesco role with Java and Kafka. '.repeat(8);
  const r = await ingestPostings(cfg, db, [
    posting(),
    posting({ url: 'https://to.indeed.com/other' }), // same company|title|city
    posting({ company: 'Tesco', title: 'SDE II', jdText: jd }),
    posting({ company: 'Tesco Bengaluru', title: 'Software Development Engineer II', jdText: jd }), // same JD
    posting({ company: 'Sabre', postedAt: 'August 01, 2026' }),
    posting({ company: 'Cisco', url: 'https://dead.example/x' }),
    posting({ company: '', url: 'not a url' }),
  ], async (u) => (u.includes('dead') ? 'dead' : 'ok'), NOW);
  assert.deepEqual(r, { received: 7, added: 2, duplicate: 2, stale: 1, dead: 1, invalid: 1 });
  const st = db.prepare('SELECT company, status FROM jobs ORDER BY id').all().map((x: any) => `${x.company}:${x.status}`);
  assert.deepEqual(st, ['Telstra:new', 'Tesco:new', 'Sabre:stale', 'Cisco:dead']);
});

test('prefilter skips known, old, excluded, senior and out-of-area hits', async () => {
  const cfg = testConfig();
  const db = memDb();
  await ingestPostings(cfg, db, [posting()], okLink, NOW);
  const base = { source: 'indeed', url: 'https://x', location: 'Pune', postedAt: 'October 20, 2026' };
  const { keep, skipped } = prefilter(cfg, db, [
    { ...base, company: 'Telstra', title: 'Software Engineer II', location: 'Bengaluru, Karnataka' },
    { ...base, company: 'Google', title: 'Software Engineer II' },
    { ...base, company: 'Citi', title: 'Senior Java Developer' },
    { ...base, company: 'Citi', title: 'Backend Developer', postedAt: 'July 01, 2026' },
    { ...base, company: 'Citi', title: 'Full Stack Developer', location: 'Chennai' },
    { ...base, company: 'Citi', title: 'Java Developer' },
    { ...base, company: 'Citi', title: 'Java Developer' },
  ], NOW);
  assert.deepEqual(keep.map((h) => h.company), ['Citi']);
  assert.deepEqual(skipped, { known: 2, 'excluded company': 1, 'title level': 1, 'older than max_age_days': 1, location: 1 });
});

test('prefilter skips hits whose cached company fails the company rules', () => {
  const cfg = testConfig();
  const db = memDb();
  upsertCompanies(cfg, db, [
    { name: 'Smallco', hqCountry: 'IN', employees: '51 to 200', ratingOverall: 4.5, ratingWlb: 4.5 },
    { name: 'Goodco', hqCountry: 'US', employees: '10,000+', ratingOverall: 4, ratingWlb: 4 },
  ], NOW);
  const base = { source: 'indeed', url: 'https://x', location: 'Pune', postedAt: 'October 20, 2026', title: 'Software Engineer II' };
  const { keep, skipped } = prefilter(cfg, db, [{ ...base, company: 'Smallco' }, { ...base, company: 'Goodco' }, { ...base, company: 'Uncached' }], NOW);
  assert.deepEqual(keep.map((h) => h.company), ['Goodco', 'Uncached']);
  assert.deepEqual(skipped, { 'company fails filters': 1 });
});

test('prefilter drops browser hits whose card asks more years than mine', () => {
  const cfg = testConfig();
  const db = memDb();
  const base = { source: 'naukri', url: 'https://x', location: 'Pune', postedAt: null, company: 'Goodco' };
  const { keep, skipped } = prefilter(cfg, db, [
    { ...base, url: 'https://x/1', title: 'Software Engineer', experience: '1-3 Yrs' },
    { ...base, url: 'https://x/2', title: 'Java Developer', experience: '4-8 Yrs' },
    { ...base, url: 'https://x/3', title: 'Backend Developer' },
  ], NOW);
  assert.deepEqual(keep.map((h) => h.title), ['Software Engineer', 'Backend Developer']);
  assert.deepEqual(skipped, { 'asks more years than mine': 1 });
});

test('browser sources are keyed by URL, so same-title postings at one company stay apart', () => {
  const cfg = testConfig();
  const db = memDb();
  const base = { source: 'naukri', location: 'Bengaluru', postedAt: '1 day ago', company: 'Cisco', title: 'Software Engineer', experience: '1-3 Yrs' };
  const { keep } = prefilter(cfg, db, [{ ...base, url: 'https://www.naukri.com/a-1' }, { ...base, url: 'https://www.naukri.com/a-2' }, { ...base, url: 'https://www.naukri.com/a-2?src=x' }], NOW);
  assert.equal(keep.length, 2);
});
