import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardScript, htmlText } from '../src/ats.ts';
import { workdayParts, type AtsBoard } from '../src/boards.ts';
import { parseConfig } from '../src/config.ts';
import { ingestPostings, type RawPosting } from '../src/ingest.ts';
import { memDb, NOW, testConfig } from './helpers.ts';

// The scripts run in a browser; Node gets a minimal DOMParser (strip tags, then decode entities, like textContent).
(globalThis as any).DOMParser = class {
  parseFromString(html: string) {
    const text = html
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&');
    return { documentElement: { textContent: text } };
  }
};

async function runBoardScript(
  script: string,
  routes: Record<string, unknown>,
  calls: { url: string; body?: string }[] = [],
): Promise<RawPosting[]> {
  (globalThis as any).fetch = async (url: string, options?: { body?: string }) => {
    calls.push({ url, body: options?.body });
    const route = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    return route
      ? { ok: true, status: 200, json: async () => route[1] }
      : { ok: false, status: 404, json: async () => ({}) };
  };
  return JSON.parse(await (0, eval)(script));
}

const daysAgo = (dayCount: number) => new Date(NOW.getTime() - dayCount * 86_400_000).toISOString();
const JOB_DESCRIPTION = 'We need 2-4 years of Java and Spring Boot. '.repeat(10);

test('greenhouse: keeps new, recent, mid-level jobs in my places; canonical link; HTML decoded', async () => {
  const cfg = testConfig();
  const acmeBoard: AtsBoard = { company: 'Acme', ats: 'greenhouse', board: 'acme' };
  const greenhouseJob = (id: number, title: string, locationName: string, ageInDays = 2) => ({
    id,
    title,
    location: { name: locationName },
    first_published: daysAgo(ageInDays),
    content: `&lt;p&gt;${JOB_DESCRIPTION}&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Kafka &amp;amp; AWS&lt;/li&gt;&lt;/ul&gt;`,
  });
  const postings = await runBoardScript(boardScript(cfg, acmeBoard, NOW), {
    'https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true': {
      jobs: [
        greenhouseJob(1, 'Software Engineer II', 'Bengaluru, India'),
        greenhouseJob(2, 'Senior Software Engineer', 'Bengaluru, India'),
        greenhouseJob(3, 'Software Engineer', 'London, UK'),
        greenhouseJob(4, 'Software Engineer', 'Pune', 90),
        greenhouseJob(5, 'Backend Engineer', 'Hyderabad'),
        greenhouseJob(6, 'Product Designer', 'Pune'),
      ],
    },
  });
  assert.deepEqual(
    postings.map((posting) => posting.url),
    ['https://boards.greenhouse.io/acme/jobs/1', 'https://boards.greenhouse.io/acme/jobs/5'],
  );
  assert.equal(postings[0]!.company, 'Acme');
  assert.equal(postings[0]!.source, 'greenhouse');
  assert.doesNotMatch(postings[0]!.jdText, /<|&lt;/);
  assert.match(postings[0]!.jdText, /Kafka & AWS/);
  const db = memDb();
  const report = ingestPostings(cfg, db, postings, NOW);
  assert.deepEqual([report.added, report.duplicate], [1, 1]); // both fixtures share one JD text
});

test('lever: remote roles, posted salary, lists folded into the JOB_DESCRIPTION', async () => {
  const cfg = testConfig();
  const postings = await runBoardScript(boardScript(cfg, { company: 'Beta', ats: 'lever', board: 'beta' }, NOW), {
    'https://api.lever.co/v0/postings/beta?mode=json': [
      {
        text: 'Full Stack Engineer',
        hostedUrl: 'https://jobs.lever.co/beta/a1',
        createdAt: Date.parse(daysAgo(3)),
        workplaceType: 'remote',
        categories: { location: 'India' },
        descriptionPlain: JOB_DESCRIPTION,
        lists: [{ text: 'Requirements', content: '<li>Node.js</li><li>Angular</li>' }],
        salaryRange: { min: 1500000, max: 2200000, currency: 'INR', interval: 'per-year-salary' },
      },
      {
        text: 'Staff Engineer',
        hostedUrl: 'https://jobs.lever.co/beta/a2',
        createdAt: Date.parse(daysAgo(3)),
        categories: { location: 'Pune' },
        descriptionPlain: JOB_DESCRIPTION,
      },
      {
        text: 'Software Engineer',
        hostedUrl: 'https://jobs.lever.co/beta/a3',
        createdAt: Date.parse(daysAgo(3)),
        workplaceType: 'remote',
        categories: { location: 'Indiana' }, // not India
        descriptionPlain: JOB_DESCRIPTION,
      },
    ],
  });
  assert.equal(postings.length, 1);
  assert.equal(postings[0]!.remote, true);
  assert.match(postings[0]!.jdText, /Requirements\nNode\.js/);
  assert.equal(postings[0]!.salaryText, '1500000-2200000 INR per-year-salary');
});

test('workday: searches each query, decides "N Locations" on the details, skips senior titles', async () => {
  const cfg = testConfig((rawConfig) => {
    rawConfig.search.queries = ['Software Engineer'];
  });
  const board = 'https://acme.wd5.myworkdayjobs.com/en-US/AcmeCareers';
  const calls: { url: string; body?: string }[] = [];
  const workdayApi = 'https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/AcmeCareers';
  const postings = await runBoardScript(
    boardScript(cfg, { company: 'Acme', ats: 'workday', board }, NOW),
    {
      [`${workdayApi}/jobs`]: {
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
      [`${workdayApi}/job/Hyderabad/SE_R1`]: {
        jobPostingInfo: {
          title: 'Software Engineer',
          location: 'Hyderabad, India',
          additionalLocations: ['Austin, TX'],
          startDate: '2026-10-26',
          jobDescription: `<p>${JOB_DESCRIPTION}</p>`,
        },
      },
    },
    calls,
  );
  assert.deepEqual(
    postings.map((posting) => posting.url),
    ['https://acme.wd5.myworkdayjobs.com/AcmeCareers/job/Hyderabad/SE_R1'],
  );
  assert.equal(postings[0]!.postedAt, '2026-10-26');
  assert.equal(JSON.parse(calls[0]!.body!).searchText, 'Software Engineer Bengaluru');
  assert.equal(calls.filter((call) => /SE_R3|SE_R4/.test(call.url)).length, 0); // no details call for filtered jobs
});

test('workdayParts, htmlText, and config validation', () => {
  assert.deepEqual(workdayParts('https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite'), {
    host: 'nvidia.wd5.myworkdayjobs.com',
    tenant: 'nvidia',
    site: 'NVIDIAExternalCareerSite',
  });
  assert.equal(workdayParts('https://example.com/careers'), null);
  assert.equal(htmlText('<p>Kafka &amp;amp; AWS&nbsp;&#8212; &#x27;Java&#39;</p>'), "Kafka &amp; AWS \u2014 'Java'");
  const invalidConfig = JSON.parse(JSON.stringify(testConfig()));
  invalidConfig.search.ats_boards = [
    { company: 'X', ats: 'workday', board: 'https://example.com/jobs' },
    { company: 'Y', ats: 'taleo', board: 'y' },
  ];
  assert.throws(() => parseConfig(invalidConfig), /ats_boards\[0\][\s\S]*ats_boards\[1\]/);
});

test('a throttled board (429) is retried after Retry-After, then read', async () => {
  const cfg = testConfig();
  let throttled = 2;
  (globalThis as any).fetch = async () =>
    throttled-- > 0
      ? { ok: false, status: 429, headers: new Headers({ 'retry-after': '0' }), json: async () => ({}) }
      : {
          ok: true,
          status: 200,
          json: async () => [
            {
              text: 'Software Engineer',
              hostedUrl: 'https://jobs.lever.co/beta/a1',
              createdAt: Date.parse(daysAgo(1)),
              categories: { location: 'Pune' },
              descriptionPlain: JOB_DESCRIPTION,
            },
          ],
        };
  const postings = JSON.parse(
    await (0, eval)(boardScript(cfg, { company: 'Beta', ats: 'lever', board: 'beta' }, NOW)),
  ) as RawPosting[];
  assert.equal(postings.length, 1);
  assert.equal(throttled, -1); // two 429s, then the answer
});
