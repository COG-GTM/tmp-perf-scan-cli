import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowHints } from '../src/screens/Settings.js';

const keys = (kind: Parameters<typeof rowHints>[0], customPlaybook = false) => rowHints(kind, { customPlaybook }).map(([k]) => k);

test('rowHints offers only the highlighted row’s actions', () => {
  assert.deepEqual(keys('repo'), ['Enter', 'd'], 'delete only on a repo mapping row');
  assert.deepEqual(keys('addRepo'), ['Enter']);
  assert.deepEqual(keys('key'), ['Enter', 'v'], 're-validate only on the key row');
  assert.deepEqual(keys('deployPlaybook'), ['Enter'], 'nothing to restore while the default is in use');
  assert.deepEqual(keys('deployPlaybook', true), ['Enter', 'r']);
  assert.deepEqual(keys('scanAutomationId'), ['Enter']);
  assert.deepEqual(keys('tag'), ['Enter']);
  assert.deepEqual(keys('info'), [], 'read-only rows have no actions');
});
