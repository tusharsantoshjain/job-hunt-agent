import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedFromSheet, upsertCompanies } from '../src/companies.ts';
import { locationProblem, runGate, salaryMaxLpa, SHORT_JD, titleProblem, yearsProblem } from '../src/gate.ts';
import { ingestPostings } from '../src/ingest.ts';
import { memDb, NOW, posting, testConfig } from './helpers.ts';

async function setup(editConfig?: (rawConfig: Record<string, any>) => void) {
  const cfg = testConfig(editConfig);
  const db = memDb();
  ingestPostings(
    cfg,
    db,
    [
      posting({ company: 'Telstra', jdText: '6+ years of experience in Java. '.repeat(10) }),
      posting({ company: 'Tesco', title: 'SDE II', jdText: 'Tesco 2-4 years Java role. '.repeat(20) }),
      posting({ company: 'Nagarro', title: 'Software Engineer', jdText: 'Nagarro 2+ years. '.repeat(20) }),
      posting({ company: 'LowPay', title: 'Software Engineer', jdText: 'LowPay 2+ years. '.repeat(20) }),
      posting({ company: 'GrumpyCo', title: 'Software Engineer', jdText: 'GrumpyCo 2+ years. '.repeat(20) }),
      posting({
        company: 'PostedPay',
        title: 'Software Engineer',
        salaryText: '₹14,00,000 - ₹20,00,000 a year',
        jdText: 'PostedPay 2+ years. '.repeat(30),
      }),
      posting({ company: 'NotCached', title: 'Software Engineer', jdText: 'NotCached 2+ years. '.repeat(20) }),
    ],
    NOW,
  );
  const largeCompany = { hqCountry: 'GB', employees: '10,000+', ratingOverall: 4, ratingWlb: 4 };
  upsertCompanies(
    cfg,
    db,
    [
      { name: 'Telstra', ...largeCompany, hqCountry: 'AU' },
      { name: 'Tesco', ...largeCompany, salaryAvgLpa: 20 },
      { name: 'Nagarro', ...largeCompany, hqCountry: 'DE' },
      { name: 'LowPay', ...largeCompany, salaryAvgLpa: 9 },
      { name: 'GrumpyCo', ...largeCompany, ratingWlb: 3.1 },
      { name: 'PostedPay', ...largeCompany },
    ],
    NOW,
  );
  return { cfg, db };
}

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
  assert.equal(titleProblem('Member of Technical Staff'), null);
  assert.equal(titleProblem('MTS 2, Backend'), null);
  assert.match(titleProblem('Senior Member of Technical Staff')!, /senior/);
  assert.match(titleProblem('Staff Software Engineer')!, /senior/);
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

test('yearsProblem ignores optional asks and non-experience years', () => {
  const cfg = testConfig(); // 2 years at NOW
  assert.equal(
    yearsProblem(cfg, 'Requirements:\n- 2+ years Java\n\n**Preferred Qualifications**\n- 5+ years in fintech', NOW),
    null,
  );
  assert.equal(yearsProblem(cfg, 'Must have 2 years of Node. Nice to have: 6+ years of Kafka.', NOW), null);
  assert.equal(yearsProblem(cfg, '2+ years required, 5+ years preferred', NOW), null);
  assert.equal(yearsProblem(cfg, 'We have 12 years of history. You bring 1-3 years.', NOW), null);
  assert.equal(yearsProblem(cfg, 'Founded 10 years ago; 2-4 yrs needed', NOW), null);
  // A later required section closes the optional one.
  assert.match(yearsProblem(cfg, 'Nice to have:\n- 6 years Go\n\n**Requirements**\n- 5+ years Java', NOW)!, /asks 5\+/);
  // Unchanged: the strictest required ask still decides.
  assert.match(yearsProblem(cfg, '6+ years of experience in Java; 2+ years of React', NOW)!, /6\+/);
});

test('locationProblem: cities, remote open to India, US-only remote', () => {
  const cfg = testConfig();
  assert.equal(locationProblem(cfg, 'Hyderabad, Telangana', ''), null);
  assert.match(locationProblem(cfg, 'Chennai', '')!, /not in my cities/);
  assert.equal(locationProblem(cfg, 'Remote', 'Work from anywhere in India'), null);
  assert.match(locationProblem(cfg, 'Remote - US', '')!, /authorization/);
  assert.match(locationProblem(cfg, 'US, Remote', '')!, /another country/);
  assert.match(locationProblem(cfg, 'Switzerland, Remote, Switzerland, Zurich', '')!, /another country/);
  assert.equal(locationProblem(cfg, 'India, Remote', ''), null);
  assert.equal(locationProblem(cfg, 'Remote, Bengaluru', ''), null);
  assert.match(locationProblem(cfg, 'Remote, Indiana', '')!, /another country/);
  assert.match(
    locationProblem(cfg, 'Remote', 'Candidates must be authorized to work in the United States')!,
    /authorization/,
  );
  assert.match(
    locationProblem(
      testConfig((rawConfig) => {
        rawConfig.search.include_remote = false;
      }),
      'Remote',
      '',
    )!,
    /off/,
  );
});

test('salaryMaxLpa', () => {
  assert.equal(salaryMaxLpa('₹12,00,000 - ₹18,00,000 a year'), 18);
  assert.equal(salaryMaxLpa('8-10 LPA'), 10);
  assert.equal(salaryMaxLpa('₹90,000 a month'), 10.8);
  assert.equal(salaryMaxLpa('₹15L - ₹35L / yr'), 35);
  assert.equal(salaryMaxLpa('Competitive'), null);
  assert.equal(salaryMaxLpa(null), null);
});

test('runGate applies every rule and leaves uncached companies for later', async () => {
  const { cfg, db } = await setup();
  const gateReport = runGate(cfg, db, NOW);
  assert.equal(gateReport.candidates, 2);
  assert.equal(gateReport.waiting, 1);
  const rows = Object.fromEntries(
    db
      .prepare('SELECT company, status, reason, flags FROM jobs')
      .all()
      .map((job: any) => [job.company, job]),
  );
  assert.equal(rows.Telstra.reason, 'asks 6+ years (I have 2)');
  assert.equal(rows.Tesco.status, 'candidate');
  assert.deepEqual(JSON.parse(rows.Tesco.flags), ['salary pending']);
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
  ingestPostings(cfg, db, [posting({ company: 'Tesco', title: 'SDE II' })], NOW);
  seedFromSheet(cfg, db, [{ company: 'Tesco', tier: 'GCC / bank' }]);
  upsertCompanies(cfg, db, [{ name: 'Tesco', hqCountry: 'GB', employees: '10,000+' }], NOW);
  assert.equal(runGate(cfg, db, NOW).candidates, 1);
  assert.deepEqual(JSON.parse((db.prepare('SELECT flags FROM jobs').get() as any).flags), [
    'salary pending',
    'ratings unknown',
  ]);
});

test('runGate accepts wanted non-MNC types and flags them; others are filtered', async () => {
  const cfg = testConfig();
  const db = memDb();
  ingestPostings(
    cfg,
    db,
    [
      posting({ company: 'Razorpay', title: 'SDE II' }),
      posting({ company: 'Tinyco', title: 'SDE II' }),
      posting({ company: 'Outsourceco', title: 'Software Engineer' }),
    ],
    NOW,
  );
  const goodRatingsAndPay = { ratingOverall: 4, ratingWlb: 4, salaryAvgLpa: 20 };
  upsertCompanies(
    cfg,
    db,
    [
      {
        name: 'Razorpay',
        hqCountry: 'IN',
        employees: '1,001 to 5,000',
        businessModel: 'product',
        fundingStage: 'd+',
        ...goodRatingsAndPay,
      },
      {
        name: 'Tinyco',
        hqCountry: 'IN',
        employees: '11 to 50',
        businessModel: 'product',
        fundingStage: 'seed',
        ...goodRatingsAndPay,
      },
      {
        name: 'Outsourceco',
        hqCountry: 'IN',
        employees: '10,000+',
        listed: true,
        businessModel: 'services',
        ...goodRatingsAndPay,
      },
    ],
    NOW,
  );
  runGate(cfg, db, NOW);
  const rows = Object.fromEntries(
    db
      .prepare('SELECT company, status, reason, flags FROM jobs')
      .all()
      .map((job: any) => [job.company, job]),
  );
  assert.equal(rows.Razorpay.status, 'candidate');
  assert.deepEqual(JSON.parse(rows.Razorpay.flags), ['indian product', 'salary pending']);
  assert.equal(rows.Tinyco.reason, 'company type early_startup not wanted');
  assert.equal(rows.Outsourceco.reason, 'company type it_services not wanted');
});

test('company_types ["any"] lets a company of unknown type through, without a type flag', async () => {
  const gateUnknownTypeJob = async (types: string[]) => {
    const cfg = testConfig((rawConfig) => {
      rawConfig.filters.company_types = types;
    });
    const db = memDb();
    ingestPostings(cfg, db, [posting({ company: 'Mystery', jdText: 'Mystery 2+ years. '.repeat(30) })], NOW);
    upsertCompanies(cfg, db, [{ name: 'Mystery', ratingOverall: 4, ratingWlb: 4 }], NOW); // no HQ or model: type unknown
    runGate(cfg, db, NOW);
    return db.prepare('SELECT status, reason, flags FROM jobs').get() as {
      status: string;
      reason: string | null;
      flags: string;
    };
  };
  assert.equal((await gateUnknownTypeJob(['mnc'])).reason, 'company type unknown');
  const anyTypeResult = await gateUnknownTypeJob(['any']);
  assert.equal(anyTypeResult.status, 'candidate');
  assert.deepEqual(JSON.parse(anyTypeResult.flags), ['salary pending']);
});

test('a cut-off JD passes the gate flagged "short JD", a full one is not flagged', () => {
  const cfg = testConfig((rawConfig) => {
    rawConfig.filters.company_types = ['any'];
  });
  const db = memDb();
  ingestPostings(
    cfg,
    db,
    [
      posting({ company: 'Shortco', url: 'https://to.indeed.com/short', jdText: 'Software Engineer II, Java.' }),
      posting({ company: 'Fullco', url: 'https://to.indeed.com/full', jdText: 'Fullco 2+ years of Java. '.repeat(20) }),
    ],
    NOW,
  );
  upsertCompanies(
    cfg,
    db,
    ['Shortco', 'Fullco'].map((name) => ({ name, ratingOverall: 4, ratingWlb: 4 })),
    NOW,
  );
  runGate(cfg, db, NOW);
  const flagsOf = (company: string) =>
    JSON.parse((db.prepare('SELECT flags FROM jobs WHERE company = ?').get(company) as { flags: string }).flags);
  assert.ok(flagsOf('Shortco').includes(SHORT_JD));
  assert.ok(!flagsOf('Fullco').includes(SHORT_JD));
});
