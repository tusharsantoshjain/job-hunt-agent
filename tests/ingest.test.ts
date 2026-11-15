import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { upsertCompanies } from '../src/companies.ts';
import { cityOf, companyKey } from '../src/names.ts';
import {
  httpLinkCheck,
  ingestPostings,
  markDeadLinks,
  parsePosted,
  prefilter,
  type RawPosting,
} from '../src/ingest.ts';
import { memDb, NOW, posting, testConfig } from './helpers.ts';

test('parsePosted handles Indeed, short and ISO dates', () => {
  assert.equal(parsePosted('October 01, 2026'), '2026-10-01');
  assert.equal(parsePosted('1 Oct 2026'), '2026-10-01');
  assert.equal(parsePosted('2026-09-15T10:00:00Z'), '2026-09-15');
  assert.equal(parsePosted('3 days ago', NOW), '2026-10-26');
  assert.equal(parsePosted('3+ weeks ago', NOW), '2026-10-08');
  assert.equal(parsePosted('Today', NOW), '2026-10-29');
  assert.equal(parsePosted('Yesterday', NOW), '2026-10-28');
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

test('ingest dedupes by key and by JD text and marks stale postings', () => {
  const cfg = testConfig();
  const db = memDb();
  const jd = 'Unique description for the Tesco role with Java and Kafka. '.repeat(8);
  const r = ingestPostings(
    cfg,
    db,
    [
      posting(),
      posting({ url: 'https://to.indeed.com/other' }), // same company|title|city
      posting({ company: 'Tesco', title: 'SDE II', jdText: jd }),
      posting({ company: 'Tesco Bengaluru', title: 'Software Development Engineer II', jdText: jd }), // same JD
      posting({ company: 'Sabre', postedAt: 'August 01, 2026' }),
      posting({ company: 'Cisco', url: 'https://jobs.example/x' }),
      posting({ company: '', url: 'not a url' }),
    ],
    NOW,
  );
  assert.deepEqual(r, { received: 7, added: 3, duplicate: 2, stale: 1, invalid: 1 });
  const st = db
    .prepare('SELECT company, status FROM jobs ORDER BY id')
    .all()
    .map((x: any) => `${x.company}:${x.status}`);
  assert.deepEqual(st, ['Telstra:new', 'Tesco:new', 'Sabre:stale', 'Cisco:new']);
});

test('prefilter skips known, old, excluded, senior and out-of-area hits', async () => {
  const cfg = testConfig();
  const db = memDb();
  ingestPostings(cfg, db, [posting()], NOW);
  const base = { source: 'indeed', url: 'https://x', location: 'Pune', postedAt: 'October 20, 2026' };
  const { keep, skipped } = prefilter(
    cfg,
    db,
    [
      { ...base, company: 'Telstra', title: 'Software Engineer II', location: 'Bengaluru, Karnataka' },
      { ...base, company: 'Google', title: 'Software Engineer II' },
      { ...base, company: 'Citi', title: 'Senior Java Developer' },
      { ...base, company: 'Citi', title: 'Backend Developer', postedAt: 'July 01, 2026' },
      { ...base, company: 'Citi', title: 'Full Stack Developer', location: 'Chennai' },
      { ...base, company: 'Citi', title: 'Java Developer' },
      { ...base, company: 'Citi', title: 'Java Developer' },
    ],
    NOW,
  );
  assert.deepEqual(
    keep.map((h) => h.company),
    ['Citi'],
  );
  assert.deepEqual(skipped, {
    known: 2,
    'excluded company': 1,
    'title level': 1,
    'older than max_age_days': 1,
    location: 1,
  });
});

test('prefilter skips hits whose cached company fails the company rules', () => {
  const cfg = testConfig();
  const db = memDb();
  upsertCompanies(
    cfg,
    db,
    [
      { name: 'Smallco', hqCountry: 'IN', employees: '51 to 200', ratingOverall: 4.5, ratingWlb: 4.5 },
      { name: 'Goodco', hqCountry: 'US', employees: '10,000+', ratingOverall: 4, ratingWlb: 4 },
    ],
    NOW,
  );
  const base = {
    source: 'indeed',
    url: 'https://x',
    location: 'Pune',
    postedAt: 'October 20, 2026',
    title: 'Software Engineer II',
  };
  const { keep, skipped } = prefilter(
    cfg,
    db,
    [
      { ...base, company: 'Smallco' },
      { ...base, company: 'Goodco' },
      { ...base, company: 'Uncached' },
    ],
    NOW,
  );
  assert.deepEqual(
    keep.map((h) => h.company),
    ['Goodco', 'Uncached'],
  );
  assert.deepEqual(skipped, { 'company fails filters': 1 });
});

test('prefilter drops browser hits whose card asks more years than mine', () => {
  const cfg = testConfig();
  const db = memDb();
  const base = { source: 'naukri', url: 'https://x', location: 'Pune', postedAt: null, company: 'Goodco' };
  const { keep, skipped } = prefilter(
    cfg,
    db,
    [
      { ...base, url: 'https://x/1', title: 'Software Engineer', experience: '1-3 Yrs' },
      { ...base, url: 'https://x/2', title: 'Java Developer', experience: '4-8 Yrs' },
      { ...base, url: 'https://x/3', title: 'Backend Developer' },
    ],
    NOW,
  );
  assert.deepEqual(
    keep.map((h) => h.title),
    ['Software Engineer', 'Backend Developer'],
  );
  assert.deepEqual(skipped, { 'asks more years than mine': 1 });
});

test('browser sources are keyed by URL, so same-title postings at one company stay apart', () => {
  const cfg = testConfig();
  const db = memDb();
  const base = {
    source: 'naukri',
    location: 'Bengaluru',
    postedAt: '1 day ago',
    company: 'Cisco',
    title: 'Software Engineer',
    experience: '1-3 Yrs',
  };
  const { keep } = prefilter(
    cfg,
    db,
    [
      { ...base, url: 'https://www.naukri.com/a-1' },
      { ...base, url: 'https://www.naukri.com/a-2' },
      { ...base, url: 'https://www.naukri.com/a-2?src=x' },
    ],
    NOW,
  );
  assert.equal(keep.length, 2);
});

test('httpLinkCheck over real HTTP: only 404 and 410 are dead; errors, blocks and timeouts are unknown', async (t) => {
  const server = createServer((req, res) => {
    const reply = (status: number, headers: Record<string, string> = {}) => {
      res.writeHead(status, headers);
      res.end('body');
    };
    if (req.headers['user-agent'] !== 'Mozilla/5.0 job-hunt-agent') return reply(400);
    if (req.url === '/open') return reply(200);
    if (req.url === '/missing') return reply(404);
    if (req.url === '/gone') return reply(410);
    if (req.url === '/bot-wall') return reply(403);
    if (req.url === '/rate-limited') return reply(429);
    if (req.url === '/broken') return reply(500);
    if (req.url === '/moved') return reply(301, { location: '/gone' });
    if (req.url === '/slow') return void setTimeout(() => reply(200), 1_000);
    reply(418);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const check = (path: string) => httpLinkCheck(base + path, 300);
  assert.equal(await check('/open'), 'ok');
  assert.equal(await check('/missing'), 'dead');
  assert.equal(await check('/gone'), 'dead');
  assert.equal(await check('/moved'), 'dead'); // redirects are followed to the final page
  assert.equal(await check('/bot-wall'), 'unknown');
  assert.equal(await check('/rate-limited'), 'unknown');
  assert.equal(await check('/broken'), 'unknown');
  assert.equal(await check('/slow'), 'unknown'); // timed out
  assert.equal(await httpLinkCheck('http://127.0.0.1:1/nothing-listens-here', 300), 'unknown');
  assert.equal(await httpLinkCheck('not a url', 300), 'unknown');
});

test('markDeadLinks marks only jobs waiting for the gate whose link is gone', async () => {
  const cfg = testConfig();
  const db = memDb();
  ingestPostings(
    cfg,
    db,
    [
      posting({ company: 'Tesco', url: 'https://jobs.example/gone' }),
      posting({ company: 'Cisco', url: 'https://jobs.example/open' }),
      posting({ company: 'Sabre', url: 'https://jobs.example/gone-too', postedAt: 'August 01, 2026' }), // stale, not checked
    ],
    NOW,
  );
  const checked: string[] = [];
  const check = async (url: string) => {
    checked.push(url);
    return url.includes('gone') ? ('dead' as const) : ('ok' as const);
  };
  assert.equal(await markDeadLinks(db, check, NOW), 1);
  const rows = db.prepare('SELECT company, status, reason FROM jobs ORDER BY id').all() as {
    company: string;
    status: string;
    reason: string | null;
  }[];
  assert.deepEqual(
    rows.map((r) => `${r.company}:${r.status}`),
    ['Tesco:dead', 'Cisco:new', 'Sabre:stale'],
  );
  assert.equal(rows[0]!.reason, 'link returns 404/410');
  assert.deepEqual(checked, ['https://jobs.example/gone', 'https://jobs.example/open']);
  assert.equal(await markDeadLinks(db, check, NOW), 0); // a dead job is not checked again
});

test('ingest: a shared company intro is not a duplicate, the same JD reposted is', () => {
  const cfg = testConfig();
  const db = memDb();
  const intro = 'Acme builds payments software used by millions of people across the world. '.repeat(25);
  const acme = (o: Partial<RawPosting>) =>
    posting({ source: 'greenhouse', company: 'Acme', title: 'Software Engineer', ...o });
  const r = ingestPostings(
    cfg,
    db,
    [
      acme({ url: 'https://boards.greenhouse.io/acme/jobs/1', jdText: `${intro} Team: payments API in Java.` }),
      acme({ url: 'https://boards.greenhouse.io/acme/jobs/2', jdText: `${intro} Team: web app in React.` }),
      acme({ url: 'https://acme.com/careers/1', jdText: `${intro} Team: payments API in Java.` }),
    ],
    NOW,
  );
  assert.equal(r.added, 2);
  assert.equal(r.duplicate, 1);
});
