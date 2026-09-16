import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtAcu, fmtDate, prIndicator, splitArgs, truncate, wrapText } from '../src/format.js';
import { formatRow, headerRow, previewLines, rowStatus, severityCell, visibleSessions } from '../src/screens/SessionList.js';
import { COMPLETED_TAG, RECORD_CLOSE, RECORD_OPEN, remediationOf, resolvedTags } from '../src/remediation.js';
import { SESSION_SHORTCUTS } from '../src/screens/SessionDetail.js';
import { resolutionCopy, tagChange } from '../src/screens/Resolve.js';
import type { Message, Session } from '../src/types.js';

test('fmtDate handles unix seconds and milliseconds', () => {
  assert.match(fmtDate(1789415802), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(fmtDate(1789415802), fmtDate(1789415802 * 1000));
  assert.equal(fmtDate(null), '—');
});

test('prIndicator', () => {
  assert.equal(prIndicator([]), '—');
  assert.equal(prIndicator(null), '—');
  assert.equal(prIndicator([{ pr_url: 'u', pr_state: 'open' }]), 'PR open');
  assert.equal(prIndicator([{ pr_url: 'u', pr_state: 'MERGED' }]), 'PR merged');
  assert.equal(prIndicator([{ pr_url: 'u', pr_state: 'draft' }]), 'PR draft');
});

test('fmtAcu, truncate, wrapText, splitArgs', () => {
  assert.equal(fmtAcu(0.18651), '0.19');
  assert.equal(fmtAcu(null), '—');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 4), 'abc');
  assert.deepEqual(wrapText('aaa bbb ccc', 7), ['aaa bbb', 'ccc']);
  assert.deepEqual(wrapText('x\n\ny', 10), ['x', '', 'y']);
  assert.deepEqual(splitArgs(`--a "b c" 'd e' f\\ g`), ['--a', 'b c', 'd e', 'f g']);
  assert.deepEqual(splitArgs(''), []);
});

const mk = (id: string, status: string, title: string, created: number, prState?: string): Session =>
  ({
    session_id: id,
    status,
    title,
    created_at: created,
    tags: [],
    pull_requests: prState ? [{ pr_url: 'https://github.com/o/r/pull/1', pr_state: prState }] : [],
    acus_consumed: 0.5,
  }) as unknown as Session;

test('visibleSessions shows PR-backed sessions by default, supports --all, sorts by created', () => {
  const all = [mk('bbbb1111', 'running', 'zeta', 3), mk('aaaa2222', 'suspended', 'alpha fix', 2, 'open'), mk('cccc3333', 'suspended', 'beta fix', 1, 'merged')];
  assert.deepEqual(visibleSessions(all, false).map((s) => s.session_id), ['cccc3333', 'aaaa2222']);
  assert.deepEqual(visibleSessions(all, true).map((s) => s.session_id), ['cccc3333', 'aaaa2222', 'bbbb1111']);
});

test('visibleSessions/rowStatus count a pr_opened record found only in an already-loaded transcript', () => {
  const legacy = mk('dddd4444', 'suspended', 'legacy fix', 1);
  const rec = {
    record_version: 1,
    finding_id: 'sfind-1',
    scan_id: 'scan-1',
    repo: 'o/r',
    severity: 'high',
    category: null,
    title: 't',
    issue: 'i',
    suggested_improvement: 's',
    additional_context: 'a',
    files: [],
    status: 'pr_opened',
    pr_url: 'https://github.com/o/r/pull/7',
    blocked_reason: null,
  };
  const transcript = [{ source: 'devin', message: `${RECORD_OPEN}\n${JSON.stringify(rec)}\n${RECORD_CLOSE}`, created_at: 2 }] as unknown as Message[];
  assert.deepEqual(visibleSessions([legacy], false), [], 'hidden until the transcript is known');
  assert.deepEqual(visibleSessions([legacy], false, { dddd4444: transcript }).map((s) => s.session_id), ['dddd4444']);
  assert.deepEqual(rowStatus(legacy, transcript), { label: 'open', color: 'green' });
});

test('rowStatus is the PR state when there is a PR, else the session status', () => {
  assert.deepEqual(rowStatus(mk('a', 'suspended', 't', 1, 'open')), { label: 'open', color: 'green' });
  assert.deepEqual(rowStatus(mk('a', 'suspended', 't', 1, 'MERGED')), { label: 'merged', color: 'magenta' });
  assert.deepEqual(rowStatus(mk('a', 'suspended', 't', 1, 'draft')), { label: 'draft', color: 'yellow' });
  assert.deepEqual(rowStatus(mk('a', 'suspended', 't', 1)), { label: 'no PR', color: 'gray' });
  assert.deepEqual(rowStatus(mk('a', 'stopped', 't', 1)), { label: 'stopped', color: 'gray' });
});

test('rowStatus: running + waiting_for_user shows the PR state (no spinner), running + working spins', () => {
  const live = (detail: string, pr?: string) => ({ ...mk('a', 'running', 't', 1, pr), status_detail: detail }) as Session;
  assert.deepEqual(rowStatus(live('waiting_for_user', 'open')), { label: 'open', color: 'green' });
  assert.deepEqual(rowStatus(live('waiting_for_user', 'merged')), { label: 'merged', color: 'magenta' });
  assert.deepEqual(rowStatus(live('waiting_for_user', 'draft')), { label: 'draft', color: 'yellow' });
  assert.deepEqual(rowStatus(live('waiting_for_user')), { label: 'no PR', color: 'gray' }, 'parked without a PR never reads running');
  assert.deepEqual(rowStatus(live('working', 'open')), { label: 'working', color: 'yellow', working: true });
});

test('rowStatus labels a session carrying completed-perf-fix as completed, over its PR state', () => {
  const done = { ...mk('a', 'suspended', 't', 1, 'open'), tags: ['finding:f1', COMPLETED_TAG] } as Session;
  assert.deepEqual(rowStatus(done), { label: 'completed', color: 'cyan' });
  assert.deepEqual(rowStatus({ ...done, status: 'working' } as Session), { label: 'working', color: 'yellow', working: true }, 'still working wins');
  assert.deepEqual(
    rowStatus({ ...done, status: 'running', status_detail: 'waiting_for_user' } as Session),
    { label: 'completed', color: 'cyan' },
    'marking complete only changes tags, so a parked live session still reads completed, not its PR state',
  );
});

test('resolvedTags: delete drops the list tag only; complete swaps it for completed-perf-fix without duplicates', () => {
  const tags = ['ads-performance-fix', 'finding:f1', 'scan:s1', 'severity:high'];
  assert.deepEqual(resolvedTags(tags, 'ads-performance-fix', 'delete'), ['finding:f1', 'scan:s1', 'severity:high']);
  assert.deepEqual(resolvedTags(tags, 'ads-performance-fix', 'complete'), ['finding:f1', 'scan:s1', 'severity:high', COMPLETED_TAG]);
  assert.deepEqual(resolvedTags([COMPLETED_TAG, 'x'], 'ads-performance-fix', 'complete'), ['x', COMPLETED_TAG]);
  assert.deepEqual(resolvedTags(null, 'ads-performance-fix', 'delete'), []);
});

test('Mark complete and Delete are detail shortcuts with their own hotkeys; the confirmation names the tags involved', () => {
  assert.deepEqual(SESSION_SHORTCUTS.filter((a) => a.id === 'complete' || a.id === 'delete').map((a) => a.hotkey), ['C', 'D']);
  assert.equal(resolutionCopy('complete', 'ads-performance-fix').title, 'Mark issue complete');
  assert.match(resolutionCopy('delete', 'ads-performance-fix').question, /remove the "ads-performance-fix" tag/i);
  assert.equal(resolutionCopy('complete', 'ads-performance-fix').question, 'You are marking this complete and it will be removed from this list');
  assert.equal(resolutionCopy('complete', 'ads-performance-fix', false).question, 'You are marking this complete and it will be staying in this list');
  assert.match(resolutionCopy('complete', 'completed-perf-fix', false).question, /already carries "completed-perf-fix"/);
  assert.match(resolutionCopy('delete', 'x', false).question, /stays in this list/);
  const change = tagChange({ tags: ['ads-performance-fix', 'finding:f1'] }, 'ads-performance-fix', 'complete');
  assert.equal(change.before, 'tags  ads-performance-fix, finding:f1');
  assert.equal(change.after, '  →   finding:f1, completed-perf-fix');
  assert.equal(tagChange({ tags: ['ads-performance-fix'] }, 'ads-performance-fix', 'delete').after, '  →   —');
});

test('rowStatus shows a working spinner for active cloud sessions, even ones with a PR', () => {
  for (const st of ['running', 'working', 'new', 'claimed', 'resuming', 'RUNNING']) {
    assert.deepEqual(rowStatus(mk('a', st, 't', 1, 'open')), { label: 'working', color: 'yellow', working: true }, st);
  }
  assert.ok(formatRow(mk('a', 'working', 'title', 1, 'open'), 80).startsWith('⟳ working —         title'));
});

test('formatRow is status + severity + title and fits the requested width', () => {
  const row = formatRow(mk('abcdefgh12345678', 'suspended', 'a very long title '.repeat(10), 1789415802, 'open'), 100);
  assert.ok(row.length <= 100, `${row.length}`);
  assert.ok(row.startsWith('open      —         a very long title'), row);
  assert.ok(row.includes('a very long title'));
  assert.equal(headerRow(100), 'status    severity  title');
  assert.equal(headerRow(100).indexOf('severity'), row.indexOf('—'), 'severity column aligns with its header');
  assert.equal(headerRow(100).indexOf('title'), row.indexOf('a very'), 'title column aligns with its header');
});

test('formatRow severity column: CRIT/HIGH from the record or tags, — placeholder without one', () => {
  const critical = { ...mk('a', 'suspended', 'batch polling', 1, 'open'), tags: ['severity:critical'] } as Session;
  assert.equal(formatRow(critical, 60), 'open      CRIT      batch polling');
  const high = { ...mk('b', 'suspended', 'legacy fix (HIGH)', 1, 'open') } as Session;
  assert.equal(formatRow(high, 60), 'open      HIGH      legacy fix (HIGH)');
  assert.equal(formatRow(mk('c', 'suspended', 'no severity', 1, 'open'), 60), 'open      —         no severity');
  // A severity published only in an already-loaded transcript counts too.
  const rec = { record_version: 1, finding_id: 'f', scan_id: 's', repo: 'o/r', severity: 'medium', category: null, title: 't', issue: 'i', suggested_improvement: 's', additional_context: '', files: [], status: 'pr_opened', pr_url: null, blocked_reason: null };
  const transcript = [{ source: 'devin', message: `${RECORD_OPEN}\n${JSON.stringify(rec)}\n${RECORD_CLOSE}`, created_at: 2 }] as unknown as Message[];
  assert.equal(formatRow(mk('d', 'suspended', 'from transcript', 1, 'open'), 60, transcript), 'open      MED       from transcript');
  assert.deepEqual(severityCell('critical'), { label: 'CRIT', color: 'red', dim: false });
  assert.deepEqual(severityCell('high'), { label: 'HIGH', color: 'yellow', dim: false });
  assert.deepEqual(severityCell('low'), { label: 'LOW', color: undefined, dim: true });
  assert.deepEqual(severityCell(null), { label: '—', color: undefined, dim: true });
});

test('previewLines: title, severity/finding/status head, PR, issue + suggested improvement, cut to height', () => {
  const s = {
    ...mk('eeee5555', 'suspended', 'perf-fix: batch polling (CRITICAL)', 1, 'open'),
    tags: ['ads-performance-fix', 'finding:sfind-1', 'severity:critical'],
    structured_output: {
      record_version: 1,
      finding_id: 'sfind-1',
      scan_id: 'scan-1',
      repo: 'o/r',
      severity: 'critical',
      category: null,
      title: 'Batch polling',
      issue: 'One eth_call per token every 2s.',
      suggested_improvement: 'Use multicall.',
      additional_context: '',
      files: ['a.ts'],
      status: 'pr_opened',
      pr_url: 'https://github.com/o/r/pull/1',
      blocked_reason: null,
    },
  } as unknown as Session;
  const lines = previewLines(s, remediationOf(s), undefined, 60, 40);
  const texts = lines.map((l) => l.text);
  assert.equal(texts[0], 'perf-fix: batch polling (CRITICAL)');
  assert.equal(texts[1], 'CRIT · sfind-1 · open');
  assert.equal(texts[2], 'PR #1 https://github.com/o/r/pull/1');
  assert.ok(texts.includes('Issue') && texts.includes('One eth_call per token every 2s.'));
  assert.ok(texts.includes('Suggested improvement') && texts.includes('Use multicall.'));
  assert.ok(texts.includes('Files') && texts.includes('a.ts'));
  const cut = previewLines(s, remediationOf(s), undefined, 60, 5);
  assert.equal(cut.length, 5);
  assert.equal(cut[4].text, '…');
  // No record: says so instead of inventing content.
  const bare = mk('ffff6666', 'suspended', 'legacy', 1);
  assert.ok(previewLines(bare, remediationOf(bare), undefined, 60, 10).some((l) => /no remediation record/.test(l.text)));
});
