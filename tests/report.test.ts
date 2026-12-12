import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ingestFit } from '../src/fit.ts';
import { renderReport } from '../src/report.ts';
import { fit, NOW, twoCandidates } from './helpers.ts';

test('report lists matches with links and the night summary', async () => {
  const { cfg, db } = await twoCandidates();
  ingestFit(cfg, db, [fit(1, 80), fit(2, 60)], NOW);
  const markdown = renderReport(cfg, db, '2026-10-29', { lines: ['gate: 2 candidates'] });
  assert.match(markdown, /## \[SDE II\]\(https:\/\/to.indeed.com\/tesco\) at Tesco/);
  assert.match(markdown, /fit \*\*80\*\* \| salary unverified/);
  assert.doesNotMatch(markdown, /Mastercard/);
  assert.match(markdown, /- gate: 2 candidates/);
});
