import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO } from '../src/config.ts';
import { parseIndeedDetails, parseIndeedSearch } from '../src/indeed.ts';

const readFixture = (fileName: string) => readFileSync(join(REPO, 'tests', 'fixtures', fileName), 'utf8');

test('parseIndeedSearch reads the connector output, wrapped or raw', () => {
  const hits = parseIndeedSearch(readFixture('indeed-search.json'));
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[0], {
    source: 'indeed',
    title: 'Software Engineer II - Full Stack - Java, React',
    externalId: 'JOBSEARCH_100046',
    company: 'Telstra',
    location: 'Bengaluru, Karnataka',
    postedAt: 'October 01, 2026',
    url: 'https://to.indeed.com/aad78glvtw7y',
  });
  assert.equal(parseIndeedSearch(JSON.parse(readFixture('indeed-search.json')).result).length, 2);
  assert.deepEqual(parseIndeedSearch('no results'), []);
});

test('parseIndeedDetails keeps the JD and drops "None" compensation', () => {
  const posting = parseIndeedDetails(readFixture('indeed-details.md'))!;
  assert.equal(posting.company, 'Telstra');
  assert.equal(posting.url, 'https://to.indeed.com/aa9pwyr77vzx');
  assert.equal(posting.salaryText, null);
  assert.match(posting.jdText, /^Employment Type[\s\S]*6\+ years/);
  assert.equal(parseIndeedDetails('garbage'), null);
});
