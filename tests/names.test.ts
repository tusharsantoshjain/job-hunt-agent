import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cityOf, companyKey, homeCountry, lookupByCompany } from '../src/names.ts';
import { testConfig } from './helpers.ts';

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

test('lookupByCompany matches by company key; homeCountry names the country', () => {
  const cfg = testConfig();
  assert.equal(lookupByCompany(cfg, { 'Nagarro Pvt Ltd': 8.5 }, 'nagarro'), 8.5);
  assert.equal(lookupByCompany(cfg, { Nagarro: 8.5 }, 'Infosys'), undefined);
  assert.equal(homeCountry(cfg), 'India');
});
