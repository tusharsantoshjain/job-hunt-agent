import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO } from '../src/config.ts';
import { parseIndeedDetails, parseIndeedSearch } from '../src/normalize.ts';

const fx = (f: string) => readFileSync(join(REPO, 'tests', 'fixtures', f), 'utf8');

test('parseIndeedSearch reads the connector output, wrapped or raw', () => {
  const hits = parseIndeedSearch(fx('indeed-search.json'));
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
  assert.equal(parseIndeedSearch(JSON.parse(fx('indeed-search.json')).result).length, 2);
  assert.deepEqual(parseIndeedSearch('no results'), []);
});

test('parseIndeedDetails keeps the JD and drops "None" compensation', () => {
  const p = parseIndeedDetails(fx('indeed-details.md'))!;
  assert.equal(p.company, 'Telstra');
  assert.equal(p.url, 'https://to.indeed.com/aa9pwyr77vzx');
  assert.equal(p.salaryText, null);
  assert.match(p.jdText, /^Employment Type[\s\S]*6\+ years/);
  assert.equal(parseIndeedDetails('garbage'), null);
});
