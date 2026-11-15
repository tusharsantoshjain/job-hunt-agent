import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrub } from '../src/scrub.ts';

test('scrub handles word terms and prefix terms', () => {
  assert.equal(
    scrub({ redact_terms: ['Falcon', 'TICKET-'] }, 'falcon TICKET-42 falconry'),
    '[internal] [internal] falconry',
  );
  assert.equal(scrub({ redact_terms: [] }, 'x'), 'x');
});
