import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO } from '../src/config.ts';
import { testConfig } from './helpers.ts';

test('cli: decide rejects a non-numeric job id', () => {
  // A throwaway config so the CLI opens a temp database, never data/jobs.db.
  const cfg = testConfig();
  const file = join(cfg.data_dir, '..', 'config.json');
  writeFileSync(file, JSON.stringify(cfg));
  const r = spawnSync(
    process.execPath,
    ['--no-warnings=ExperimentalWarning', join(REPO, 'src', 'cli.ts'), 'decide', 'abc', 'approve'],
    {
      encoding: 'utf8',
      env: { ...process.env, JHA_CONFIG: file },
    },
  );
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage: decide/);
});
