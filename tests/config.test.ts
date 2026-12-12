import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { testConfig } from './helpers.ts';

test('parseConfig rejects bad values with every problem listed', () => {
  const configWith = (editConfig: (rawConfig: any) => void) => {
    const rawConfig = JSON.parse(JSON.stringify(testConfig()));
    editConfig(rawConfig);
    return rawConfig;
  };
  assert.throws(
    () =>
      parseConfig(
        configWith((rawConfig) => {
          rawConfig.search.queries = ['ok', ''];
        }),
      ),
    /search.queries/,
  );
  assert.throws(
    () =>
      parseConfig(
        configWith((rawConfig) => {
          rawConfig.filters.experience_since = '2024-13';
        }),
      ),
    /experience_since/,
  );
  assert.throws(
    () =>
      parseConfig(
        configWith((rawConfig) => {
          rawConfig.fit.min_score = 170;
          rawConfig.fit.max_matches_per_night = 0;
        }),
      ),
    /min_score[\s\S]*max_matches_per_night/,
  );
  assert.throws(
    () =>
      parseConfig(
        configWith((rawConfig) => {
          rawConfig.web = [{ source: 'x', url: 'http://no-q', terms: [] }];
        }),
      ),
    /web\[0\]/,
  );
  assert.throws(
    () =>
      parseConfig(
        configWith((rawConfig) => {
          rawConfig.search.cities.push('Chennai');
        }),
      ),
    /web\[0\] \(naukri\) has no spelling for "Chennai"/,
  );
  assert.throws(
    () =>
      parseConfig(
        configWith((rawConfig) => {
          rawConfig.search.country = 'India';
        }),
      ),
    /search.country/,
  );
  assert.throws(
    () =>
      parseConfig(
        configWith((rawConfig) => {
          delete rawConfig.sheet.first_data_row;
          delete rawConfig.sheet.tiers;
        }),
      ),
    /first_data_row[\s\S]*tiers/,
  );
  assert.doesNotThrow(() => parseConfig(configWith(() => {})));
});
