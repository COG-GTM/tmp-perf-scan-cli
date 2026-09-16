import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RECORD_CLOSE,
  RECORD_OPEN,
  findingFromPrompt,
  fmtSeverity,
  parseRecord,
  parseRecordBlock,
  primaryPr,
  recordFromMessages,
  remediationOf,
  tagValue,
} from '../src/remediation.js';
import { findingLines, SESSION_SHORTCUTS, sessionActions } from '../src/screens/SessionDetail.js';
import type { Message, Session } from '../src/types.js';

const record = {
  record_version: 1,
  finding_id: 'sfind-b8da534186fb464a960ebef38b15b9cd',
  scan_id: 'scan-c0e88ea177ef41159fe54068c246c589',
  repo: 'COG-GTM/metamask-mobile',
  severity: 'critical',
  category: 'network',
  title: 'Memoize owned-collectibles filter',
  issue: 'The selector re-filters every render.',
  suggested_improvement: 'Wrap the filter in createSelector.',
  additional_context: 'Covered by existing selector tests.',
  files: ['app/selectors/collectibles.ts'],
  status: 'pr_opened',
  pr_url: 'https://github.com/COG-GTM/metamask-mobile/pull/123',
  blocked_reason: null,
};

const session = (over: Partial<Session> = {}): Session =>
  ({
    session_id: 'devin-1',
    title: 'Fix: memoize',
    status: 'suspended',
    url: 'https://app.devin.ai/sessions/1',
    tags: ['ads-performance-fix'],
    pull_requests: [],
    structured_output: null,
    created_at: 1,
    ...over,
  }) as unknown as Session;

const msg = (source: string, message: string): Message => ({ source, message, created_at: 1 }) as unknown as Message;

test('parseRecord accepts a complete v1 record and rejects incomplete/unknown ones', () => {
  assert.deepEqual(parseRecord(record), record);
  assert.equal(parseRecord({ ...record, record_version: 2 }), null);
  assert.equal(parseRecord({ ...record, issue: '' }), null);
  assert.equal(parseRecord({ ...record, suggested_improvement: '' }), null);
  assert.equal(parseRecord({ ...record, additional_context: '' })?.additional_context, '', 'empty additional_context is tolerated');
  assert.equal(parseRecord({ ...record, additional_context: null }), null);
  assert.equal(parseRecord({ ...record, status: 'done' }), null);
  assert.equal(parseRecord({ ...record, severity: 'blocker' }), null);
  assert.equal(parseRecord({ ...record, category: null })?.category, null, 'explicit null is a value');
  assert.equal(parseRecord({ ...record, category: undefined }), null, 'omitted nullable key rejects');
  assert.equal(parseRecord({ ...record, pr_url: undefined }), null, 'omitted pr_url rejects');
  assert.equal(parseRecord({ ...record, blocked_reason: undefined }), null, 'omitted blocked_reason rejects');
  assert.equal(parseRecord({ ...record, pr_url: 42 }), null, 'wrong-typed nullable field rejects');
  assert.equal(parseRecord(null), null);
  assert.equal(parseRecord('{}'), null);
  assert.equal(parseRecord({ ...record, files: 'not-a-list' }), null, 'files must be a string array');
  assert.equal(parseRecord({ ...record, files: ['a', 1] }), null);
  assert.equal(parseRecord({ ...record, files: undefined }), null);
});

test('parseRecordBlock finds the last valid delimited block, tolerating code fences', () => {
  const bad = `${RECORD_OPEN}\n{not json}\n${RECORD_CLOSE}`;
  const good = `${RECORD_OPEN}\n\`\`\`json\n${JSON.stringify(record)}\n\`\`\`\n${RECORD_CLOSE}`;
  assert.deepEqual(parseRecordBlock(`intro\n${good}\nlater\n${bad}`), record);
  assert.equal(parseRecordBlock('no block here'), null);
  assert.equal(parseRecordBlock(null), null);
  const ctx = 'See:\n```ts\nconst x = 1;\n```\ndone';
  const fencedInside = `${RECORD_OPEN}\n\`\`\`json\n${JSON.stringify({ ...record, additional_context: ctx })}\n\`\`\`\n${RECORD_CLOSE}`;
  assert.equal(parseRecordBlock(fencedInside)?.additional_context, ctx, 'fences inside string values survive');
  assert.deepEqual(parseRecordBlock(`${RECORD_OPEN}\n${JSON.stringify(record)}\n${RECORD_CLOSE}`), record, 'unfenced block');
  const unfenced = `${RECORD_OPEN}\n${JSON.stringify(record)}\n${RECORD_CLOSE}`;
  assert.deepEqual(parseRecordBlock(`${unfenced}\ntext\n${RECORD_CLOSE}`), record, 'stray trailing close marker is ignored');
  assert.deepEqual(parseRecordBlock(`${RECORD_CLOSE}\n${unfenced}`), record, 'stray leading close marker is ignored');
  assert.deepEqual(parseRecordBlock(`${RECORD_OPEN}\noops\n${unfenced}`), record, 'unterminated earlier open does not hide a later block');
  assert.equal(parseRecordBlock(`${RECORD_OPEN}\n${JSON.stringify(record)}`), null, 'open without close');
  const quoted = { ...record, additional_context: `The footer says ${RECORD_CLOSE} when complete` };
  assert.deepEqual(
    parseRecordBlock(`${RECORD_OPEN}\n${JSON.stringify(quoted)}\n${RECORD_CLOSE}`),
    quoted,
    'close marker quoted inside a string value does not truncate the block',
  );
  assert.deepEqual(
    parseRecordBlock(`${RECORD_OPEN}\n\`\`\`json\n${JSON.stringify(quoted)}\n\`\`\`\n${RECORD_CLOSE}\nlater ${RECORD_CLOSE}`),
    quoted,
    'quoted close inside a fenced block plus a stray trailing close',
  );
});

test('recordFromMessages ignores user messages and scans from the end', () => {
  const block = `${RECORD_OPEN}\n${JSON.stringify(record)}\n${RECORD_CLOSE}`;
  const older = `${RECORD_OPEN}\n${JSON.stringify({ ...record, status: 'blocked', pr_url: null, blocked_reason: 'flaky' })}\n${RECORD_CLOSE}`;
  assert.equal(recordFromMessages([msg('user', block)]), null);
  assert.equal(recordFromMessages([msg('devin', older), msg('devin', block)])?.status, 'pr_opened');
  assert.equal(recordFromMessages(null), null);
});

const prompt = `Remediate performance finding sfind-abc123 (high) from code scan scan-def456 in COG-GTM/metamask-mobile.

Finding title: Avoid redundant balance polling
Category: network
Files: app/core/Engine.ts (L10-L40), app/util/poll.ts
Problem: Balances are polled every 2s even when the screen is hidden.
Recommendation: Pause polling while the app is backgrounded.

Do the work.`;

test('findingFromPrompt reconstructs a partial finding from a legacy dispatch prompt', () => {
  const f = findingFromPrompt([msg('user', prompt), msg('devin', 'ok')]);
  assert.ok(f);
  assert.equal(f.finding_id, 'sfind-abc123');
  assert.equal(f.scan_id, 'scan-def456');
  assert.equal(f.severity, 'high');
  assert.equal(f.repo, 'COG-GTM/metamask-mobile');
  assert.equal(f.title, 'Avoid redundant balance polling');
  assert.equal(f.category, 'network');
  assert.deepEqual(f.files, ['app/core/Engine.ts', 'app/util/poll.ts']);
  assert.match(f.issue, /polled every 2s/);
  assert.match(f.suggested_improvement, /Pause polling/);
  assert.equal(findingFromPrompt([msg('user', 'unrelated prompt')]), null);

  const multiline = prompt.replace('Problem: Balances are polled every 2s even when the screen is hidden.', 'Problem: Balances are polled every 2s.\nEven when the screen is hidden.\n- and on every navigation').replace(/\n\nDo the work\.$/, '');
  const m = findingFromPrompt([msg('user', multiline)]);
  assert.ok(m);
  assert.equal(m.issue, 'Balances are polled every 2s.\nEven when the screen is hidden.\n- and on every navigation');
  assert.equal(m.suggested_improvement, 'Pause polling while the app is backgrounded.', 'last section runs to end of input');
});

test('remediationOf prefers structured_output, then message block, then prompt, then tags', () => {
  const structured = remediationOf(session({ structured_output: record }), [msg('user', prompt)]);
  assert.equal(structured.source, 'structured_output');
  assert.equal(structured.finding_id, record.finding_id);

  const block = `${RECORD_OPEN}\n${JSON.stringify(record)}\n${RECORD_CLOSE}`;
  const viaMsg = remediationOf(session(), [msg('user', prompt), msg('devin', block)]);
  assert.equal(viaMsg.source, 'message');
  assert.equal(viaMsg.record?.status, 'pr_opened');

  const { pr_url: _omitted, ...incomplete } = record;
  const fallback = remediationOf(session({ structured_output: incomplete }), [msg('user', prompt), msg('devin', block)]);
  assert.equal(fallback.source, 'message', 'an incomplete structured record yields to a complete transcript record');
  assert.equal(fallback.record?.pr_url, record.pr_url);

  const viaPrompt = remediationOf(session(), [msg('user', prompt)]);
  assert.equal(viaPrompt.source, 'prompt');
  assert.equal(viaPrompt.record, null);
  assert.equal(viaPrompt.finding?.finding_id, 'sfind-abc123');

  const viaTags = remediationOf(session({ tags: ['ads-performance-fix', 'finding:sfind-t1', 'scan:scan-t2', 'severity:critical'] }));
  assert.equal(viaTags.source, null);
  assert.equal(viaTags.finding_id, 'sfind-t1');
  assert.equal(viaTags.scan_id, 'scan-t2');
  assert.equal(viaTags.severity, 'critical');

  const legacy = remediationOf(session({ title: 'perf-fix: something slow (HIGH)' }));
  assert.equal(legacy.finding_id, null);
  assert.equal(legacy.severity, 'high');
  assert.equal(legacy.finding, null);
});

test('primaryPr trusts the API list first and only falls back to a real pr_opened URL', () => {
  const api = { pr_url: 'https://github.com/o/r/pull/1', pr_state: 'open' };
  assert.deepEqual(primaryPr(session({ pull_requests: [api] }), record), api);
  assert.deepEqual(primaryPr(session(), record), { pr_url: record.pr_url, pr_state: 'open' });
  assert.equal(primaryPr(session(), { ...record, status: 'blocked', pr_url: null, blocked_reason: 'x' }), null);
  assert.equal(primaryPr(session(), { ...record, pr_url: 'not-a-pr' }), null);
  assert.equal(primaryPr(session(), null), null);
});

test('tagValue and fmtSeverity', () => {
  assert.equal(tagValue(['a', 'finding:sfind-1'], 'finding:'), 'sfind-1');
  assert.equal(tagValue(['finding:'], 'finding:'), null);
  assert.equal(tagValue(null, 'finding:'), null);
  assert.equal(fmtSeverity('critical'), 'CRIT');
  assert.equal(fmtSeverity('high'), 'HIGH');
  assert.equal(fmtSeverity(null), '—');
});

test('findingLines renders the compact record and a sane fallback for legacy sessions', () => {
  const rem = remediationOf(session({ structured_output: record }));
  const lines = findingLines(rem, primaryPr(session(), rem.record), 120);
  assert.equal(lines[0], `CRIT · ${record.finding_id} · ${record.scan_id} · via structured_output`);
  assert.equal(lines[1], record.title);
  assert.match(lines[2], /^status  pr_opened$/);
  assert.match(lines[3], /^pr      PR #123 open https:/);
  assert.ok(lines.includes('Issue') && lines.includes('Suggested improvement') && lines.includes('Additional context'));

  const narrow = findingLines(rem, primaryPr(session(), rem.record), 60);
  assert.ok(narrow.every((l) => l.length <= 60), 'no line overflows a narrow terminal');
  assert.equal(narrow[0], `CRIT · ${record.finding_id} ·`);
  assert.ok(narrow[1].startsWith(record.scan_id), 'header wraps instead of truncating');
  assert.ok(narrow.slice(0, 3).join(' ').includes('via structured_output'));
  const prIdx = narrow.findIndex((l) => l.startsWith('pr      PR #123 open'));
  assert.ok(prIdx > 0 && narrow[prIdx + 1].startsWith('        https://'), 'wrapped field lines keep the label indent');

  const legacy = findingLines(remediationOf(session()), null, 80);
  assert.equal(legacy[0], 'no finding metadata on this session');
  assert.match(legacy[2], /No remediation record/);
});

test('sessionActions is exactly deploy / make adjustments / open finding / view session / view PR; Open finding and View PR disable without their target', () => {
  const none = sessionActions(null, null);
  assert.deepEqual(none.map((a) => [a.id, a.hotkey, a.label, !!a.disabled]), [
    ['launch', 'd', 'Deploy this fix', false],
    ['adjust', 'm', 'Make adjustments', false],
    ['finding', 'f', 'Open finding', true],
    ['open', 'o', 'View session', false],
    ['pr', 'v', 'View PR', true],
  ]);
  const findingUrl = 'https://app.devin.ai/sessions/scan?tab=scan_findings&stage=unassigned&finding=sfind-1';
  const withBoth = sessionActions({ pr_url: record.pr_url, pr_state: 'open' }, findingUrl);
  assert.ok(withBoth.every((a) => !a.disabled));
  assert.deepEqual(sessionActions({ pr_url: 'not a url', pr_state: 'open' }, null).map((a) => !!a.disabled), [false, false, true, false, false]);
  assert.deepEqual(sessionActions(null, findingUrl).map((a) => !!a.disabled), [false, false, false, false, true]);
  assert.equal(withBoth.find((a) => a.id === 'pr')?.hotkey, 'v');
  assert.equal(withBoth.findIndex((a) => a.id === 'finding') + 1, withBoth.findIndex((a) => a.id === 'open'), 'Open finding sits right before View session');
  assert.ok(!none.some((a) => a.hotkey === 'p'), 'p is no longer a detail hotkey');
});

test('checkout / mark complete / delete are shortcuts only, with hotkeys distinct from the buttons', () => {
  assert.deepEqual(SESSION_SHORTCUTS.map((a) => [a.id, a.hotkey, a.label]), [['checkout', 'c', 'checkout PR'], ['complete', 'C', 'mark complete'], ['delete', 'D', 'delete']]);
  const keys = [...sessionActions(null, null), ...SESSION_SHORTCUTS].map((a) => a.hotkey);
  assert.equal(new Set(keys).size, keys.length, 'hotkeys are distinct');
});
