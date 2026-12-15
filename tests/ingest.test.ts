import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { upsertCompanies } from '../src/companies.ts';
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
  assert.equal(parsePosted('1 Foo 2026'), null); // unknown month
  assert.equal(parsePosted(null), null);
});

test('ingest dedupes by key and by JD text and marks stale postings', () => {
  const cfg = testConfig();
  const db = memDb();
  const tescoJobDescription = 'Unique description for the Tesco role with Java and Kafka. '.repeat(8);
  const result = ingestPostings(
    cfg,
    db,
    [
      posting(),
      posting({ url: 'https://to.indeed.com/other' }), // same company|title|city
      posting({ company: 'Tesco', title: 'SDE II', jdText: tescoJobDescription }),
      posting({ company: 'Tesco Bengaluru', title: 'Software Development Engineer II', jdText: tescoJobDescription }), // same JD
      posting({ company: 'Sabre', postedAt: 'August 01, 2026' }),
      posting({ company: 'Cisco', url: 'https://jobs.example/x' }),
      posting({ company: '', url: 'not a url' }),
    ],
    NOW,
  );
  assert.deepEqual(result, { received: 7, added: 3, duplicate: 2, stale: 1, invalid: 1 });
  const companyStatuses = db
    .prepare('SELECT company, status FROM jobs ORDER BY id')
    .all()
    .map((job: any) => `${job.company}:${job.status}`);
  assert.deepEqual(companyStatuses, ['Telstra:new', 'Tesco:new', 'Sabre:stale', 'Cisco:new']);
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
      { ...base, company: 'Lowpay', title: 'Java Developer', url: 'https://y', salaryText: '₹4L - ₹8L / yr' },
      { ...base, company: 'Citi', title: 'Java Developer' },
      { ...base, company: 'Citi', title: 'Java Developer' },
    ],
    NOW,
  );
  assert.deepEqual(
    keep.map((hit) => hit.company),
    ['Citi'],
  );
  assert.deepEqual(skipped, {
    known: 2,
    'excluded company': 1,
    'title level': 1,
    'older than max_age_days': 1,
    location: 1,
    'posted pay under floor': 1,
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
    keep.map((hit) => hit.company),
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
    keep.map((hit) => hit.title),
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

test('httpLinkCheck over real HTTP: only 404 and 410 are dead; errors, blocks and timeouts are unknown', async (testContext) => {
  const server = createServer((request, response) => {
    const reply = (status: number, headers: Record<string, string> = {}) => {
      response.writeHead(status, headers);
      response.end('body');
    };
    if (request.headers['user-agent'] !== 'Mozilla/5.0 job-hunt-agent') return reply(400);
    if (request.url === '/open') return reply(200);
    if (request.url === '/missing') return reply(404);
    if (request.url === '/gone') return reply(410);
    if (request.url === '/bot-wall') return reply(403);
    if (request.url === '/rate-limited') return reply(429);
    if (request.url === '/broken') return reply(500);
    if (request.url === '/moved') return reply(301, { location: '/gone' });
    if (request.url === '/slow') return void setTimeout(() => reply(200), 1_000);
    reply(418);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  testContext.after(() => {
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
    rows.map((row) => `${row.company}:${row.status}`),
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
  const acmePosting = (overrides: Partial<RawPosting>) =>
    posting({ source: 'greenhouse', company: 'Acme', title: 'Software Engineer', ...overrides });
  const result = ingestPostings(
    cfg,
    db,
    [
      acmePosting({ url: 'https://boards.greenhouse.io/acme/jobs/1', jdText: `${intro} Team: payments API in Java.` }),
      acmePosting({ url: 'https://boards.greenhouse.io/acme/jobs/2', jdText: `${intro} Team: web app in React.` }),
      acmePosting({ url: 'https://acme.com/careers/1', jdText: `${intro} Team: payments API in Java.` }),
    ],
    NOW,
  );
  assert.equal(result.added, 2);
  assert.equal(result.duplicate, 1);
});
