import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atsPlan, boardScript } from '../src/ats.ts';
import { workdayParts, type AtsBoard } from '../src/boards.ts';
import { parseConfig } from '../src/config.ts';
import { ingestPostings, type RawPosting } from '../src/ingest.ts';
import { memDb, NOW, testConfig } from './helpers.ts';

// The scripts run in a browser; Node gets a minimal DOMParser (strip tags, then decode entities, like textContent).
(globalThis as any).DOMParser = class {
  parseFromString(s: string) {
    const text = s
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&');
    return { documentElement: { textContent: text } };
  }
};

async function run(
  script: string,
  routes: Record<string, unknown>,
  calls: { url: string; body?: string }[] = [],
): Promise<RawPosting[]> {
  (globalThis as any).fetch = async (url: string, init?: { body?: string }) => {
    calls.push({ url, body: init?.body });
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    return hit
      ? { ok: true, status: 200, json: async () => hit[1] }
      : { ok: false, status: 404, json: async () => ({}) };
  };
  return JSON.parse(await (0, eval)(script));
}

const days = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const JD = 'We need 2-4 years of Java and Spring Boot. '.repeat(10);

test('greenhouse: keeps new, recent, mid-level jobs in my places; canonical link; HTML decoded', async () => {
  const cfg = testConfig();
  const b: AtsBoard = { company: 'Acme', ats: 'greenhouse', board: 'acme' };
  const job = (id: number, title: string, loc: string, age = 2) => ({
    id,
    title,
    location: { name: loc },
    first_published: days(age),
    content: `&lt;p&gt;${JD}&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Kafka &amp;amp; AWS&lt;/li&gt;&lt;/ul&gt;`,
  });
  const out = await run(boardScript(cfg, b, ['https://boards.greenhouse.io/acme/jobs/5'], NOW), {
    'https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true': {
      jobs: [
        job(1, 'Software Engineer II', 'Bengaluru, India'),
        job(2, 'Senior Software Engineer', 'Bengaluru, India'),
        job(3, 'Software Engineer', 'London, UK'),
        job(4, 'Software Engineer', 'Pune', 90),
        job(5, 'Backend Engineer', 'Hyderabad'),
        job(6, 'Product Designer', 'Pune'),
      ],
    },
  });
  assert.deepEqual(
    out.map((p) => p.url),
    ['https://boards.greenhouse.io/acme/jobs/1'],
  );
  assert.equal(out[0]!.company, 'Acme');
  assert.equal(out[0]!.source, 'greenhouse');
  assert.doesNotMatch(out[0]!.jdText, /<|&lt;/);
  assert.match(out[0]!.jdText, /Kafka & AWS/);
  const db = memDb();
  assert.equal(ingestPostings(cfg, db, out, NOW).added, 1);
});

test('lever: remote roles, posted salary, lists folded into the JD', async () => {
  const cfg = testConfig();
  const out = await run(boardScript(cfg, { company: 'Beta', ats: 'lever', board: 'beta' }, [], NOW), {
    'https://api.lever.co/v0/postings/beta?mode=json': [
      {
        text: 'Full Stack Engineer',
        hostedUrl: 'https://jobs.lever.co/beta/a1',
        createdAt: Date.parse(days(3)),
        workplaceType: 'remote',
        categories: { location: 'India' },
        descriptionPlain: JD,
        lists: [{ text: 'Requirements', content: '<li>Node.js</li><li>Angular</li>' }],
        salaryRange: { min: 1500000, max: 2200000, currency: 'INR', interval: 'per-year-salary' },
      },
      {
        text: 'Staff Engineer',
        hostedUrl: 'https://jobs.lever.co/beta/a2',
        createdAt: Date.parse(days(3)),
        categories: { location: 'Pune' },
        descriptionPlain: JD,
      },
      {
        text: 'Software Engineer',
        hostedUrl: 'https://jobs.lever.co/beta/a3',
        createdAt: Date.parse(days(3)),
        workplaceType: 'remote',
        categories: { location: 'Indiana' }, // not India
        descriptionPlain: JD,
      },
    ],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.remote, true);
  assert.match(out[0]!.jdText, /Requirements\nNode\.js/);
  assert.equal(out[0]!.salaryText, '1500000-2200000 INR per-year-salary');
});

test('workday: searches each query, decides "N Locations" on the details, skips senior titles', async () => {
  const cfg = testConfig((c) => {
    c.search.queries = ['Software Engineer'];
  });
  const board = 'https://acme.wd5.myworkdayjobs.com/en-US/AcmeCareers';
  const calls: { url: string; body?: string }[] = [];
  const api = 'https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/AcmeCareers';
  const out = await run(
    boardScript(cfg, { company: 'Acme', ats: 'workday', board }, [], NOW),
    {
      [`${api}/jobs`]: {
        total: 3,
        jobPostings: [
          {
            title: 'Software Engineer',
            externalPath: '/job/Hyderabad/SE_R1',
            locationsText: '2 Locations',
            postedOn: 'Posted 3 Days Ago',
          },
          {
            title: 'Senior Software Engineer',
            externalPath: '/job/Pune/SSE_R2',
            locationsText: 'Pune',
            postedOn: 'Posted Today',
          },
          {
            title: 'Software Engineer',
            externalPath: '/job/Austin/SE_R3',
            locationsText: 'Austin, TX',
            postedOn: 'Posted Yesterday',
          },
          {
            title: 'Software Engineer',
            externalPath: '/job/US-Remote/SE_R4',
            locationsText: 'US, Remote',
            postedOn: 'Posted Today',
          },
        ],
      },
      [`${api}/job/Hyderabad/SE_R1`]: {
        jobPostingInfo: {
          title: 'Software Engineer',
          location: 'Hyderabad, India',
          additionalLocations: ['Austin, TX'],
          startDate: '2026-10-26',
          jobDescription: `<p>${JD}</p>`,
        },
      },
    },
    calls,
  );
  assert.deepEqual(
    out.map((p) => p.url),
    ['https://acme.wd5.myworkdayjobs.com/AcmeCareers/job/Hyderabad/SE_R1'],
  );
  assert.equal(out[0]!.postedAt, '2026-10-26');
  assert.equal(JSON.parse(calls[0]!.body!).searchText, 'Software Engineer Bengaluru');
  assert.equal(calls.filter((c) => /SE_R3|SE_R4/.test(c.url)).length, 0); // no details call for filtered jobs
});

test('workdayParts, boards in the plan, and config validation', () => {
  assert.deepEqual(workdayParts('https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite'), {
    host: 'nvidia.wd5.myworkdayjobs.com',
    tenant: 'nvidia',
    site: 'NVIDIAExternalCareerSite',
  });
  assert.equal(workdayParts('https://example.com/careers'), null);
  const cfg = testConfig((c) => {
    c.search.ats_boards = [{ company: 'Acme', ats: 'greenhouse', board: 'acme' }];
  });
  const plan = atsPlan(cfg, memDb(), NOW);
  assert.equal(plan[0]!.page, 'https://boards-api.greenhouse.io/v1/boards/acme/jobs');
  assert.match(plan[0]!.script, /^\(async function readBoard\(/);
  const bad = JSON.parse(JSON.stringify(testConfig()));
  bad.search.ats_boards = [
    { company: 'X', ats: 'workday', board: 'https://example.com/jobs' },
    { company: 'Y', ats: 'taleo', board: 'y' },
  ];
  assert.throws(() => parseConfig(bad), /ats_boards\[0\][\s\S]*ats_boards\[1\]/);
});
