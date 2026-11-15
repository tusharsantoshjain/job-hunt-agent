import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { testConfig } from './helpers.ts';

test('parseConfig rejects bad values with every problem listed', () => {
  const raw = (over: (c: any) => void) => {
    const c = JSON.parse(JSON.stringify(testConfig()));
    over(c);
    return c;
  };
  assert.throws(
    () =>
      parseConfig(
        raw((c) => {
          c.search.queries = ['ok', ''];
        }),
      ),
    /search.queries/,
  );
  assert.throws(
    () =>
      parseConfig(
        raw((c) => {
          c.filters.experience_since = '2024-13';
        }),
      ),
    /experience_since/,
  );
  assert.throws(
    () =>
      parseConfig(
        raw((c) => {
          c.fit.min_score = 170;
          c.fit.max_matches_per_night = 0;
        }),
      ),
    /min_score[\s\S]*max_matches_per_night/,
  );
  assert.throws(
    () =>
      parseConfig(
        raw((c) => {
          c.web = [{ source: 'x', url: 'http://no-q', terms: [] }];
        }),
      ),
    /web\[0\]/,
  );
  assert.throws(
    () =>
      parseConfig(
        raw((c) => {
          c.search.cities.push('Chennai');
        }),
      ),
    /web\[0\] \(naukri\) has no spelling for "Chennai"/,
  );
  assert.throws(
    () =>
      parseConfig(
        raw((c) => {
          c.search.country = 'India';
        }),
      ),
    /search.country/,
  );
  assert.throws(
    () =>
      parseConfig(
        raw((c) => {
          delete c.sheet.first_data_row;
          delete c.sheet.tiers;
        }),
      ),
    /first_data_row[\s\S]*tiers/,
  );
  assert.doesNotThrow(() => parseConfig(raw(() => {})));
});
