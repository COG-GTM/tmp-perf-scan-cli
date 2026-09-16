import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildVars, MESSAGES_MAX_CHARS, renderMessages, renderTemplate, TEMPLATE_VARS } from '../src/template.js';
import type { Message, Session } from '../src/types.js';

const session = {
  session_id: 'abc123def456',
  url: 'https://app.devin.ai/sessions/abc123def456',
  status: 'suspended',
  status_detail: 'inactivity',
  title: 'perf-fix: thing',
  tags: ['ads-performance-fix'],
  created_at: 1789415802,
  acus_consumed: 0.234,
  pull_requests: [{ pr_url: 'https://github.com/COG-GTM/metamask-mobile/pull/4242', pr_state: 'open' }],
} as unknown as Session;

test('buildVars covers every declared template variable except messages', () => {
  const vars = buildVars(session, { tag: 'ads-performance-fix', repoPath: '/repo' });
  for (const v of TEMPLATE_VARS.filter((x) => x !== 'messages')) assert.ok(v in vars, v);
  assert.equal(vars.pr_number, '4242');
  assert.equal(vars.repo, 'COG-GTM/metamask-mobile');
  assert.equal(vars.repo_path, '/repo');
  assert.equal(vars.acus, '0.23');
});

test('renderTemplate substitutes vars and reports empty + unknown ones', async () => {
  const noPr = { ...session, pull_requests: [] } as Session;
  const r = await renderTemplate('Review {{pr_url}} (#{{pr_number}}) for {{title}} in {{repo_path}} {{bogus}}', noPr, { tag: 't', repoPath: null });
  assert.equal(r.text, 'Review  (#) for perf-fix: thing in  {{bogus}}');
  assert.deepEqual([...r.missing].sort(), ['bogus', 'pr_number', 'pr_url', 'repo_path']);
});

test('{{messages}} triggers the fetch only when used, and is truncated', async () => {
  let fetched = 0;
  const big: Message[] = Array.from({ length: 400 }, (_, i) => ({
    event_id: `e${i}`, source: i % 2 ? 'devin' : 'user', message: 'x'.repeat(100), created_at: 1789415802 + i, username: null, user_id: null, origin: null,
  }));
  const ctx = { tag: 't', repoPath: null, fetchMessages: async () => (fetched++, big) };
  const without = await renderTemplate('no transcript here {{title}}', session, ctx);
  assert.equal(fetched, 0);
  assert.equal(without.missing.length, 0);

  const withMsgs = await renderTemplate('T:\n{{messages}}\nend', session, ctx);
  assert.equal(fetched, 1);
  assert.ok(withMsgs.text.includes('…[truncated]'));
  assert.ok(withMsgs.text.length < MESSAGES_MAX_CHARS + 200);
  assert.ok(withMsgs.text.startsWith('T:\n[user @ '));
});

test('renderMessages formats source and time, no truncation when short', () => {
  const out = renderMessages([{ event_id: 'e', source: 'devin', message: 'hi', created_at: 1789415802, username: null, user_id: null, origin: null }]);
  assert.match(out, /^\[devin @ \d{4}-\d{2}-\d{2} \d{2}:\d{2}\] hi$/);
});
