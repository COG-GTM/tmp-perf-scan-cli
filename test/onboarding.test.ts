import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, ENV_API_KEY, ENV_ORG_ID } from '../src/config.js';
import { envLocks, firstIncompleteStep, keyVerdict, messagesEnabledAfter, onboardingSteps, setupNeeded, setupReason } from '../src/onboarding.js';
import type { PermCheck } from '../src/types.js';

const env = {} as NodeJS.ProcessEnv;
const check = (id: PermCheck['id'], ok: boolean): PermCheck => ({ id, label: id, ok, httpStatus: ok ? 200 : 403, detail: '' });

test('onboardingSteps: fresh config → nothing done, both required steps missing, setup needed', () => {
  const steps = onboardingSteps(DEFAULT_CONFIG, { env });
  assert.deepEqual(steps.map((s) => [s.id, s.required, s.done]), [
    ['org', true, false],
    ['key', true, false],
    ['repo', false, false],
    ['scan', false, false],
  ]);
  assert.equal(setupNeeded(DEFAULT_CONFIG, { env }), true);
  assert.equal(setupReason(steps), 'Missing: organization id, API key.');
  assert.equal(firstIncompleteStep(steps), 'org');
});

test('onboardingSteps: env overrides satisfy the required steps; optional ones stay open', () => {
  const e = { [ENV_API_KEY]: 'k', [ENV_ORG_ID]: 'org_x' } as NodeJS.ProcessEnv;
  const steps = onboardingSteps(DEFAULT_CONFIG, { env: e });
  assert.equal(setupNeeded(DEFAULT_CONFIG, { env: e }), false, 'required from env → the list opens directly');
  assert.equal(setupReason(steps), undefined);
  assert.equal(firstIncompleteStep(steps), 'repo', 'the wizard resumes at the first optional step');
});

test('onboardingSteps: org id without key → reason names only the key; wizard starts at key', () => {
  const steps = onboardingSteps({ ...DEFAULT_CONFIG, orgId: 'org_x' }, { env });
  assert.equal(setupReason(steps), 'Missing: API key.');
  assert.equal(firstIncompleteStep(steps), 'key');
});

test('onboardingSteps: repo step is done only with a non-blank explicit mapping; scan step with a non-empty id', () => {
  const byId = (steps: ReturnType<typeof onboardingSteps>) => Object.fromEntries(steps.map((s) => [s.id, s.done]));
  assert.equal(byId(onboardingSteps({ ...DEFAULT_CONFIG, repos: { 'a/b': '/x' } }, { env })).repo, true);
  assert.equal(byId(onboardingSteps({ ...DEFAULT_CONFIG, repos: { 'a/b': '  ' } }, { env })).repo, false);
  assert.equal(byId(onboardingSteps({ ...DEFAULT_CONFIG, repos: {} }, { env })).repo, false);
  assert.equal(byId(onboardingSteps({ ...DEFAULT_CONFIG, scanAutomationId: 'auto-1' }, { env })).scan, true);
  assert.equal(byId(onboardingSteps({ ...DEFAULT_CONFIG, scanAutomationId: '  ' }, { env })).scan, false);
});

test('firstIncompleteStep: everything done → first step (Settings re-run)', () => {
  const steps = onboardingSteps({ ...DEFAULT_CONFIG, apiKey: 'k', orgId: 'o', repos: { 'a/b': '/r' }, scanAutomationId: 'auto-1' }, { env });
  assert.ok(steps.every((s) => s.done));
  assert.equal(firstIncompleteStep(steps), 'org');
});

test('keyVerdict: list, tag filter and automations are required; messages only disables transcript features', () => {
  assert.equal(keyVerdict([]).canSave, false, 'nothing probed yet');
  const all = [check('list', true), check('messages', true), check('tagFilter', true), check('automations', true)];
  assert.deepEqual(keyVerdict(all), { canSave: true, failedRequired: [], failedOptional: [] });
  const noAutomations = [check('list', true), check('messages', true), check('tagFilter', true), check('automations', false)];
  assert.deepEqual(keyVerdict(noAutomations), { canSave: false, failedRequired: ['automations'], failedOptional: [] });
  const noMessages = [check('list', true), check('messages', false), check('tagFilter', true), check('automations', true)];
  assert.deepEqual(keyVerdict(noMessages), { canSave: true, failedRequired: [], failedOptional: ['messages'] });
  const listFailed = [check('list', false), { ...check('messages', false), skipped: true }, { ...check('tagFilter', false), skipped: true }, { ...check('automations', false), skipped: true }];
  assert.deepEqual(keyVerdict(listFailed).failedRequired, ['list', 'tagFilter', 'automations']);
});

test('envLocks: env-pinned credentials are reported so the wizard shows them read-only', () => {
  assert.deepEqual(envLocks({}), { org: false, key: false });
  assert.deepEqual(envLocks({ [ENV_ORG_ID]: 'org_1' }), { org: true, key: false });
  assert.deepEqual(envLocks({ [ENV_API_KEY]: 'k' }), { org: false, key: true });
  assert.deepEqual(envLocks({ DEVIN_ENTERPRISE_API_KEY: 'legacy' }), { org: false, key: true });
  assert.deepEqual(envLocks({ [ENV_ORG_ID]: '  ', [ENV_API_KEY]: '' }), { org: false, key: false });
});

test('messagesEnabledAfter: only a definitive denial disables transcripts; transient / skipped probes keep the current setting', () => {
  const ok = [check('list', true), check('messages', true)];
  assert.equal(messagesEnabledAfter(ok, false), true);
  const denied = [check('list', true), { ...check('messages', false), httpStatus: 403 }];
  assert.equal(messagesEnabledAfter(denied, true), false);
  const gone = [check('list', true), { ...check('messages', false), httpStatus: 404 }];
  assert.equal(messagesEnabledAfter(gone, true), false);
  const flaky = [check('list', true), { ...check('messages', false), httpStatus: 503 }];
  assert.equal(messagesEnabledAfter(flaky, true), true);
  assert.equal(messagesEnabledAfter(flaky, false), false);
  const network = [check('list', true), { ...check('messages', false), httpStatus: null }];
  assert.equal(messagesEnabledAfter(network, true), true);
  const skipped = [check('list', false), { ...check('messages', false), skipped: true }];
  assert.equal(messagesEnabledAfter(skipped, true), true);
  assert.equal(messagesEnabledAfter([], true), true);
});
