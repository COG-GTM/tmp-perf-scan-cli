import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DIRTY_TREE_ERROR, parsePrUrl, type Preflight } from '../src/git.js';
import { deployStep, withGuidance } from '../src/screens/Deploy.js';
import { automationRow, shownAutomations } from '../src/screens/SessionList.js';
import type { AutomationInfo } from '../src/types.js';

test('withGuidance appends the optional operator text to the playbook prompt, or leaves it untouched', () => {
  assert.equal(withGuidance('do the thing', ''), 'do the thing');
  assert.equal(withGuidance('do the thing', '  \n '), 'do the thing');
  assert.equal(withGuidance('do the thing', ' focus on tests '), 'do the thing\n\nAdditional guidance from the operator:\nfocus on tests');
});

test('deployStep: structural preflight errors always refuse; only a checkout already on pr-N is used as-is', () => {
  const pr = parsePrUrl('https://github.com/COG-GTM/metamask-mobile/pull/1746')!;
  const pf = (over: Partial<Preflight>): Preflight => ({
    path: '/dev/metamask-mobile',
    exists: true,
    isGitRepo: true,
    originUrl: 'https://github.com/COG-GTM/metamask-mobile.git',
    originMatches: true,
    clean: true,
    currentBranch: 'main',
    branchExists: false,
    errors: [],
    ...over,
  });

  assert.deepEqual(deployStep(pf({}), pr), { kind: 'checkout' });
  assert.deepEqual(deployStep(pf({ currentBranch: 'pr-1745' }), pr), { kind: 'checkout' });
  assert.deepEqual(deployStep(pf({ currentBranch: null }), pr), { kind: 'checkout' });
  assert.deepEqual(deployStep(pf({ currentBranch: 'pr-1746' }), pr), { kind: 'ready' });
  assert.deepEqual(deployStep(pf({ currentBranch: 'pr-1746', clean: false, errors: [DIRTY_TREE_ERROR] }), pr), { kind: 'ready' }, 'local edits from the last run are kept');

  const dirtyElsewhere = deployStep(pf({ clean: false, errors: [DIRTY_TREE_ERROR] }), pr);
  assert.equal(dirtyElsewhere.kind, 'refuse');
  assert.match((dirtyElsewhere as { reason: string }).reason, /on main with uncommitted changes/);

  // A stale mapping pointing at another checkout that happens to be on pr-1746 must not start devin there.
  const foreign = deployStep(
    pf({ currentBranch: 'pr-1746', originUrl: 'https://github.com/other/app.git', originMatches: false, clean: false, errors: ['origin https://github.com/other/app.git does not match COG-GTM/metamask-mobile', DIRTY_TREE_ERROR] }),
    pr,
  );
  assert.equal(foreign.kind, 'refuse');
  assert.equal((foreign as { reason: string }).reason, '/dev/metamask-mobile: origin https://github.com/other/app.git does not match COG-GTM/metamask-mobile');

  const missing = deployStep(pf({ exists: false, isGitRepo: false, originMatches: false, clean: false, currentBranch: null, errors: ['path does not exist'] }), pr);
  assert.deepEqual(missing, { kind: 'refuse', reason: '/dev/metamask-mobile: path does not exist' });
  const notGit = deployStep(pf({ isGitRepo: false, originMatches: false, clean: false, currentBranch: null, errors: ['not a git repository'] }), pr);
  assert.deepEqual(notGit, { kind: 'refuse', reason: '/dev/metamask-mobile: not a git repository' });
});

const info = (over: Partial<AutomationInfo> = {}): AutomationInfo => ({
  id: 'auto-4b42500880154b7caf09a4d676dca011',
  role: 'scan',
  name: 'MetaMask perf scan',
  enabled: true,
  recurrences: ['DTSTART;TZID=America/Los_Angeles:19700101T000000\nRRULE:FREQ=DAILY;BYHOUR=13;BYMINUTE=20'],
  lastFiredAt: null,
  latestRunSessionUrl: 'https://app.devin.ai/sessions/abc',
  latestRunUrl: 'https://app.devin.ai/sessions/abc',
  error: null,
  ...over,
});

test('automationRow shows just the title and the localized next run; degraded states stay one short word', () => {
  const now = Date.UTC(2026, 8, 15, 0, 41);
  assert.deepEqual(automationRow(info(), now, 'America/Los_Angeles'), { title: 'MetaMask perf scan', next: 'next tomorrow 1:20 PM', muted: false });
  assert.deepEqual(automationRow(info(), now, 'Europe/Berlin'), { title: 'MetaMask perf scan', next: 'next today 10:20 PM', muted: false });
  assert.deepEqual(automationRow(info({ enabled: false }), now), { title: 'MetaMask perf scan', next: 'disabled', muted: true });
  assert.deepEqual(automationRow(info({ recurrences: [] }), now), { title: 'MetaMask perf scan', next: 'no schedule', muted: true });
});

test('shownAutomations hides automations that could not be fetched; disabled/unscheduled ones still show', () => {
  const ok = info();
  const disabled = info({ id: 'auto-2', role: 'remediation', enabled: false });
  const failed = info({ id: 'auto-3', role: 'remediation', name: null, error: 'HTTP 403' });
  assert.deepEqual(shownAutomations([failed, ok, disabled]), [ok, disabled]);
  assert.deepEqual(shownAutomations([failed]), []);
});
