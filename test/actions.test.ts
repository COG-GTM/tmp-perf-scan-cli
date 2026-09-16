import { test } from 'node:test';
import assert from 'node:assert/strict';
import { automationInfo, changeCredentials, configuredAutomations, continueInCloud, createApi, hasApiKey, findingUrl, isAwaiting, isTransientFailure, isWorking, latestRunUrlFor, loadAutomations, loadMessages, loadSessions, recurrencesOf, refreshSession, resolveSession, scanFindingsUrl, scanFindingUrl, TagsChangedError } from '../src/actions.js';
import { DEFAULT_CONFIG, ENV_API_KEY, ENV_ORG_ID, LEGACY_ENV_API_KEY } from '../src/config.js';
import { ApiError } from '../src/api/devin.js';
import { getState, initStore, setState, type AppState } from '../src/store.js';
import type { Session } from '../src/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sess = (id: string, tag: string, status = 'suspended'): Session =>
  ({ session_id: id, status, title: id, tags: [tag], created_at: 1, pull_requests: [], url: `https://app.devin.ai/sessions/${id}` }) as unknown as Session;

function init(over: Partial<AppState> = {}): void {
  initStore({
    config: { ...DEFAULT_CONFIG, apiKey: 'k', orgId: 'org_9' },
    configPath: '/dev/null',
    tag: 'alpha',
    showAll: false,
    mock: false,
    sessions: [],
    automations: [],
    loading: false,
    error: null,
    cursor: 0,
    screens: [{ name: 'list' }],
    playbooks: { version: 1, playbooks: [] },
    messages: {},
    devinOnPath: false,
    status: null,
    warnings: [],
    ...over,
  });
}

/** fetch stub: each tag's list resolves when its deferred is released; `cloudTags` is what GET /sessions/{id} reports (the cloud's current tags). */
function deferredFetch(cloudTags: Record<string, string[]> = {}): { fetch: typeof fetch; release: (tag: string) => void; puts: Array<{ url: string; body: unknown }> } {
  const waiting = new Map<string, () => void>();
  const puts: Array<{ url: string; body: unknown }> = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (init?.method === 'PUT') {
      puts.push({ url: url.pathname, body: JSON.parse(String(init.body)) });
      return new Response(String(init.body), { status: 200 });
    }
    const one = /\/sessions\/([^/]+)$/.exec(url.pathname);
    if (one && !init?.method) {
      const id = decodeURIComponent(one[1]);
      return new Response(JSON.stringify({ ...sess(id, 'alpha'), tags: cloudTags[id] ?? ['alpha'] }), { status: 200 });
    }
    if (init?.method === 'POST') {
      const id = url.pathname.split('/').at(-2)!;
      return new Response(JSON.stringify(sess(id, 'alpha', 'working')), { status: 200 });
    }
    const tag = url.searchParams.get('tags')!;
    await new Promise<void>((r) => waiting.set(tag, r));
    return new Response(JSON.stringify({ items: [sess(`${tag}-1`, tag)], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
  }) as typeof fetch;
  return { fetch: f, release: (tag) => waiting.get(tag)?.(), puts };
}

test('isWorking recognises the active cloud statuses only', () => {
  for (const s of ['working', 'Running', 'new', 'claimed', 'resuming', 'resumed']) assert.ok(isWorking({ status: s }), s);
  for (const s of ['suspended', 'finished', 'blocked', 'expired', '']) assert.ok(!isWorking({ status: s }), s);
});

test('a running session whose status_detail says it is waiting is awaiting, not working', () => {
  // v3 API: an idle session reads `status: running, status_detail: waiting_for_user`; a busy one `status_detail: working`.
  for (const d of ['waiting_for_user', 'waiting_for_approval', 'finished', 'blocked', 'Awaiting instructions', 'blocked on approval', 'inactivity']) {
    assert.ok(!isWorking({ status: 'running', status_detail: d }), d);
    assert.ok(isAwaiting({ status: 'running', status_detail: d }), d);
  }
  for (const d of ['working', null, undefined, '', 'mock: working on your follow-up']) {
    assert.ok(isWorking({ status: 'running', status_detail: d }), String(d));
    assert.ok(!isAwaiting({ status: 'running', status_detail: d }), String(d));
  }
  assert.ok(!isAwaiting({ status: 'suspended', status_detail: 'waiting_for_user' }), 'only live sessions await');
  assert.ok(!isAwaiting({ status: 'suspended', status_detail: 'inactivity' }));
});

test('a late response for a previously selected tag never replaces the current list', async () => {
  init();
  const d = deferredFetch();
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    const first = loadSessions({ quiet: true }); // polling the old tag…
    setState({ tag: 'beta', sessions: [], cursor: 0 }); // …user switches tag
    const second = loadSessions();
    d.release('beta');
    await second;
    assert.deepEqual(getState().sessions.map((s) => s.session_id), ['beta-1']);
    d.release('alpha');
    await first;
    assert.deepEqual(getState().sessions.map((s) => s.session_id), ['beta-1'], 'stale alpha response discarded');
    assert.equal(getState().loading, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('only the newest request for the same tag commits', async () => {
  init();
  const seen: string[] = [];
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const mine = ++n;
    await new Promise((r) => setTimeout(r, mine === 1 ? 30 : 1));
    seen.push(`req${mine}`);
    return new Response(JSON.stringify({ items: [sess(`from-req${mine}`, 'alpha')], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    await Promise.all([loadSessions(), loadSessions()]);
    assert.deepEqual(seen, ['req2', 'req1'], 'first request finished last');
    assert.deepEqual(getState().sessions.map((s) => s.session_id), ['from-req2']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a quiet poll that overtakes a foreground refresh does not strand the loading flag', async () => {
  init();
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const mine = ++n;
    if (mine === 2) {
      await new Promise((r) => setTimeout(r, 1));
      throw new Error('poll failed');
    }
    await new Promise((r) => setTimeout(r, 30));
    return new Response(JSON.stringify({ items: [sess(`from-req${mine}`, 'alpha')], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    const foreground = loadSessions(); // user pressed r, slow…
    const poll = loadSessions({ quiet: true }); // …interval fires and fails fast
    await poll;
    assert.equal(getState().loading, true, 'quiet failure leaves loading alone');
    await foreground;
    assert.equal(getState().loading, false, 'foreground settles the flag it owns');
    assert.equal(getState().error, null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a later quiet poll that fails does not discard the successful foreground response', async () => {
  init({ sessions: [sess('old', 'alpha')] });
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    const mine = ++n;
    if (mine === 2) throw new Error('poll failed');
    await new Promise((r) => setTimeout(r, 10));
    return new Response(JSON.stringify({ items: [sess('fresh', 'alpha')], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    const foreground = loadSessions();
    await loadSessions({ quiet: true }).catch(() => {});
    await foreground;
    assert.deepEqual(getState().sessions.map((s) => s.session_id), ['fresh'], 'foreground data still lands');
    assert.equal(getState().loading, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a quiet poll drops cached transcripts of sessions that changed and keeps the rest', async () => {
  const unchanged = { ...sess('same', 'alpha'), updated_at: 5 } as Session;
  const finishing = { ...sess('done', 'alpha', 'working'), updated_at: 5 } as Session;
  const bumped = { ...sess('edited', 'alpha'), updated_at: 5 } as Session;
  init({ sessions: [unchanged, finishing, bumped], messages: { same: [], done: [], edited: [] } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        items: [unchanged, { ...finishing, status: 'suspended' }, { ...bumped, updated_at: 6 }],
        end_cursor: null,
        has_next_page: false,
        total: 3,
      }),
      { status: 200 },
    )) as typeof fetch;
  try {
    await loadSessions({ quiet: true });
    assert.deepEqual(Object.keys(getState().messages), ['same']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a foreground refresh keeps transcripts of unchanged sessions (transcript-only PRs stay listed)', async () => {
  const legacy = { ...sess('legacy', 'alpha'), updated_at: 5 } as Session;
  const moved = { ...sess('moved', 'alpha'), updated_at: 5 } as Session;
  init({ sessions: [legacy, moved], messages: { legacy: [], moved: [] } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ items: [legacy, { ...moved, updated_at: 6 }], end_cursor: null, has_next_page: false, total: 2 }), { status: 200 })) as typeof fetch;
  try {
    await loadSessions();
    assert.deepEqual(Object.keys(getState().messages), ['legacy']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a transcript fetch that was in flight when the quiet poll saw the session change is not cached', async () => {
  const working = { ...sess('devin-w', 'alpha', 'working'), updated_at: 1 } as Session;
  init({ sessions: [working], messages: { 'devin-w': [] } });
  let releaseMessages: () => void = () => {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/messages')) {
      await new Promise<void>((r) => (releaseMessages = r));
      return new Response(JSON.stringify({ items: [], end_cursor: null, has_next_page: false, total: 0 }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [{ ...working, status: 'suspended' }], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    setState({ messages: {} });
    const fetching = loadMessages('devin-w');
    setState({ messages: { 'devin-w': [] } }); // pretend an earlier fetch had cached it
    await loadSessions({ quiet: true }); // session finished → cache dropped, generation bumped
    assert.ok(!('devin-w' in getState().messages));
    releaseMessages();
    await fetching;
    assert.ok(!('devin-w' in getState().messages), 'stale in-flight transcript not restored');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('continueInCloud invalidates a transcript fetch that was already in flight', async () => {
  init({ sessions: [sess('devin-abc', 'alpha')] });
  let releaseMessages: () => void = () => {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(JSON.stringify(sess('devin-abc', 'alpha', 'working')), { status: 200 });
    await new Promise<void>((r) => (releaseMessages = r));
    return new Response(JSON.stringify({ items: [{ message_id: 'm1', type: 'user_message', content: 'before follow-up', created_at: 1 }], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    const fetching = loadMessages('devin-abc'); // detail started loading the legacy transcript…
    await continueInCloud('devin-abc', 'also add a test'); // …user sends a follow-up before it lands
    releaseMessages();
    await fetching;
    assert.ok(!('devin-abc' in getState().messages), 'pre-follow-up transcript must not be cached');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('continueInCloud keeps list-only fields the messages POST returns as null', async () => {
  const cached = { ...sess('devin-abc', 'alpha'), structured_output: { status: 'pr_opened' }, status_detail: 'PR open', title: 'perf-fix: ENS cache' } as Session;
  init({ sessions: [cached] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ...sess('devin-abc', 'alpha', 'working'), structured_output: null, status_detail: null, title: null }), { status: 200 })) as typeof fetch;
  try {
    const returned = await continueInCloud('devin-abc', 'go on');
    const after = getState().sessions[0];
    assert.equal(after.status, 'working');
    assert.deepEqual(after.structured_output, { status: 'pr_opened' });
    assert.equal(after.status_detail, 'PR open');
    assert.equal(after.title, 'perf-fix: ENS cache');
    assert.deepEqual(returned, after, 'the confirmation screen gets the merged session, not the raw POST body');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('continueInCloud drops a stale waiting_for_user detail when the POST reports the session live again', async () => {
  const parked = { ...sess('devin-abc', 'alpha', 'running'), status_detail: 'waiting_for_user' } as Session;
  init({ sessions: [parked] });
  assert.ok(isAwaiting(parked));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ...sess('devin-abc', 'alpha', 'working'), status_detail: null }), { status: 200 })) as typeof fetch;
  try {
    await continueInCloud('devin-abc', 'add a test');
    const after = getState().sessions[0];
    assert.equal(after.status, 'working');
    assert.equal(after.status_detail, null, 'the idle detail must not survive the follow-up');
    assert.ok(isWorking(after), 'so the list spins and keeps polling');
    assert.ok(!isAwaiting(after));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('continueInCloud (mock) flips the originating session to working and drops its cached transcript', async () => {
  init({ mock: true, tag: 'ads-performance-fix' });
  await loadSessions();
  const target = getState().sessions.find((s) => s.session_id.startsWith('mock0000'))!;
  setState({ messages: { [target.session_id]: [] } });
  const updated = await continueInCloud(target.session_id, 'also add a test');
  assert.equal(updated.status, 'working');
  assert.equal(updated.url, target.url, 'same browser session, not a new one');
  assert.ok(!(target.session_id in getState().messages));
  assert.ok(isWorking(getState().sessions.find((s) => s.session_id === target.session_id)!));
  await loadSessions({ quiet: true });
  assert.equal(getState().sessions.find((s) => s.session_id === target.session_id)!.status, 'working', 'override survives a reload');
});

test('resolveSession (live) delete PUTs the tags minus the list tag and drops the session from the list', async () => {
  const target = { ...sess('devin-abc', 'alpha'), tags: ['alpha', 'finding:f1', 'severity:high'] } as Session;
  init({ sessions: [target, sess('devin-def', 'alpha')], messages: { 'devin-abc': [] }, cursor: 1 });
  const d = deferredFetch({ 'devin-abc': ['alpha', 'finding:f1', 'severity:high'] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    const tags = await resolveSession('devin-abc', 'delete');
    assert.deepEqual(d.puts, [{ url: '/v3/organizations/org_9/sessions/devin-abc/tags', body: { tags: ['finding:f1', 'severity:high'] } }]);
    assert.deepEqual(tags, ['finding:f1', 'severity:high']);
    assert.deepEqual(getState().sessions.map((s) => s.session_id), ['devin-def']);
    assert.ok(!('devin-abc' in getState().messages), 'cached transcript dropped');
    assert.equal(getState().cursor, 0, 'cursor clamped to the shorter list');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('refreshSession (live) pulls the cloud\'s current tags into the row, and resolveSession PUTs from that same row', async () => {
  const target = { ...sess('devin-abc', 'alpha'), tags: ['finding:f1', 'alpha'] } as Session; // cached row predates owner:alice
  init({ sessions: [target] });
  const d = deferredFetch({ 'devin-abc': ['finding:f1', 'alpha', 'owner:alice'] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    const stale = loadSessions({ quiet: true }); // a poll from before the refresh, still lists the old tags
    const shown = await refreshSession('devin-abc');
    assert.deepEqual(shown.tags, ['finding:f1', 'alpha', 'owner:alice']);
    assert.deepEqual(getState().sessions[0].tags, shown.tags, 'the confirmation previews the refreshed row');
    d.release('alpha');
    await stale;
    assert.deepEqual(getState().sessions[0].tags, shown.tags, 'the older list response cannot roll the row back');
    const tags = await resolveSession('devin-abc', 'complete');
    assert.deepEqual(tags, ['finding:f1', 'owner:alice', 'completed-perf-fix'], 'tags added in the cloud since the list loaded survive');
    assert.deepEqual(d.puts[0].body, { tags: ['finding:f1', 'owner:alice', 'completed-perf-fix'] });
    assert.equal(getState().sessions.length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('refreshSession rejects for an unknown row and surfaces API errors without touching the list', async () => {
  init({ sessions: [sess('devin-abc', 'alpha')] });
  await assert.rejects(refreshSession('devin-nope'), /not in the loaded list/);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('{"detail":"nope"}', { status: 502 })) as typeof fetch;
  try {
    await assert.rejects(refreshSession('devin-abc'), /502/);
    assert.deepEqual(getState().sessions.map((s) => s.tags), [['alpha']]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveSession keeps the row (with its new tags) when it still carries the list tag, e.g. completing from the completed list', async () => {
  const target = { ...sess('devin-abc', 'completed-perf-fix'), tags: ['finding:f1', 'completed-perf-fix'] } as Session;
  init({ tag: 'completed-perf-fix', sessions: [target] });
  const d = deferredFetch({ 'devin-abc': ['finding:f1', 'completed-perf-fix'] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    await resolveSession('devin-abc', 'complete');
    assert.deepEqual(getState().sessions.map((s) => s.tags), [['finding:f1', 'completed-perf-fix']], 'still listed');
    await resolveSession('devin-abc', 'delete');
    assert.equal(getState().sessions.length, 0, 'delete from the completed list drops completed-perf-fix and the row');
    assert.deepEqual(d.puts.at(-1)!.body, { tags: ['finding:f1'] });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveSession leaves the list untouched when the PUT fails', async () => {
  init({ sessions: [sess('devin-abc', 'alpha')] });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    init?.method === 'PUT'
      ? new Response(JSON.stringify({ detail: 'Forbidden' }), { status: 403 })
      : new Response(JSON.stringify(sess('devin-abc', 'alpha')), { status: 200 })) as typeof fetch;
  try {
    await assert.rejects(resolveSession('devin-abc', 'delete'), /403/);
    assert.equal(getState().sessions.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveSession refuses to PUT when the cloud\'s tags differ from the ones confirmed: row updated, TagsChangedError, no write', async () => {
  init({ sessions: [{ ...sess('devin-abc', 'alpha'), tags: ['alpha', 'finding:f1'] } as Session] });
  const cloud: Record<string, string[]> = { 'devin-abc': ['alpha', 'finding:f1', 'owner:alice'] }; // added while the confirmation sat open
  const d = deferredFetch(cloud);
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    await assert.rejects(resolveSession('devin-abc', 'complete'), (e: unknown) => e instanceof TagsChangedError && e.tags.includes('owner:alice'));
    assert.equal(d.puts.length, 0, 'nothing written');
    assert.deepEqual(getState().sessions[0].tags, ['alpha', 'finding:f1', 'owner:alice'], 'row now shows the cloud\'s tags for re-confirmation');
    const tags = await resolveSession('devin-abc', 'complete'); // second y, against the new preview
    assert.deepEqual(tags, ['finding:f1', 'owner:alice', 'completed-perf-fix']);
    assert.equal(d.puts.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveSession rejects a session that is not in the loaded list', async () => {
  init();
  await assert.rejects(resolveSession('ghost', 'complete'), /not in the loaded list/);
});

test('a list response in flight when resolveSession landed cannot bring the session back', async () => {
  init({ sessions: [sess('alpha-1', 'alpha')] });
  const d = deferredFetch();
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    const stale = loadSessions({ quiet: true }); // still lists alpha-1
    await resolveSession('alpha-1', 'delete');
    assert.equal(getState().sessions.length, 0);
    d.release('alpha');
    await stale;
    assert.equal(getState().sessions.length, 0, 'pre-PUT list discarded');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveSession (mock) keeps the session out of the list across reloads; complete marks it completed', async () => {
  init({ mock: true, tag: 'ads-performance-fix' });
  await loadSessions();
  const before = getState().sessions.length;
  const [gone, done] = getState().sessions;
  await resolveSession(gone.session_id, 'delete');
  const tags = await resolveSession(done.session_id, 'complete');
  assert.ok(tags.includes('completed-perf-fix') && !tags.includes('ads-performance-fix'));
  await loadSessions();
  assert.equal(getState().sessions.length, before - 2);
  assert.ok(!getState().sessions.some((s) => s.session_id === gone.session_id || s.session_id === done.session_id));
});

test('continueInCloud (live) POSTs to the session and upserts the returned session', async () => {
  init({ sessions: [sess('devin-abc', 'alpha')] });
  const d = deferredFetch();
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    const updated = await continueInCloud('devin-abc', 'go on');
    assert.equal(updated.status, 'working');
    assert.equal(getState().sessions[0].status, 'working');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a list response that was in flight when continueInCloud landed cannot revert the session to its pre-POST status', async () => {
  init({ sessions: [sess('alpha-1', 'alpha', 'suspended')] });
  const d = deferredFetch();
  const realFetch = globalThis.fetch;
  globalThis.fetch = d.fetch;
  try {
    const stale = loadSessions({ quiet: true }); // polled before the POST; its payload says suspended
    const updated = await continueInCloud('alpha-1', 'go');
    assert.equal(updated.status, 'working');
    assert.equal(getState().sessions[0].status, 'working');
    d.release('alpha');
    await stale;
    assert.equal(getState().sessions[0].status, 'working', 'stale pre-POST list discarded');
    const fresh = loadSessions({ quiet: true });
    d.release('alpha');
    await fresh;
    assert.equal(getState().sessions[0].status, 'suspended', 'a list started after the POST still commits');
  } finally {
    globalThis.fetch = realFetch;
  }
});

const RRULE = 'DTSTART;TZID=America/Los_Angeles:19700101T000000\nRRULE:FREQ=DAILY;BYHOUR=13;BYMINUTE=20';
const automation = (id: string, over: Record<string, unknown> = {}) => ({
  automation_id: id,
  name: `Auto ${id}`,
  enabled: true,
  triggers: [
    { trigger_id: 't1', event_type: 'schedule', conditions: { any: [{ all: [{ field: 'schedule', operator: 'recurrence', value: RRULE }] }] } },
    { trigger_id: 't2', event_type: 'github.push', conditions: { any: [{ all: [{ field: 'repo', operator: 'eq', value: 'x/y' }] }] } },
    { trigger_id: 't3', event_type: 'manual', conditions: null },
  ],
  last_invocation: { fired_at: 1_700_000_000, status: 'completed' },
  ...over,
});

test('recurrencesOf / automationInfo pull only the schedule strings and fall back to the automation page', () => {
  const a = automation('auto-1');
  assert.deepEqual(recurrencesOf(a), [RRULE]);
  const scan = automationInfo(a, 'https://app.devin.ai/sessions/abc');
  assert.equal(scan.role, 'scan');
  assert.equal(scan.lastFiredAt, 1_700_000_000);
  assert.equal(scan.latestRunSessionUrl, 'https://app.devin.ai/sessions/abc', 'the raw root session url is kept alongside the shaped link');
  assert.equal(scan.latestRunUrl, 'https://app.devin.ai/sessions/abc?tab=scan_findings&stage=unassigned');
  const none = automationInfo(a, null);
  assert.equal(none.latestRunUrl, 'https://app.devin.ai/automations/1');
  assert.equal(none.latestRunSessionUrl, null);
  assert.equal(automationInfo(automation('auto-2', { last_invocation: null, triggers: [] }), null).lastFiredAt, null);
});

test('configuredAutomations: only the scan automation; the first fixture only in --mock with nothing set', () => {
  const cfg = { ...DEFAULT_CONFIG, scanAutomationId: ' auto-s ' };
  assert.deepEqual(configuredAutomations(cfg, false), [{ role: 'scan', id: 'auto-s' }]);
  assert.deepEqual(configuredAutomations(cfg, true), [{ role: 'scan', id: 'auto-s' }], 'a configured id disables the fixture default');
  assert.deepEqual(configuredAutomations(DEFAULT_CONFIG, false), []);
  const mock = configuredAutomations(DEFAULT_CONFIG, true);
  assert.deepEqual(mock.map((m) => m.role), ['scan']);
  assert.ok(mock.every((m) => m.id.startsWith('auto-')));
});

test('loadAutomations (mock) reads fixtures; an unknown id degrades to an unavailable row that still opens the automation page', async () => {
  init({ mock: true });
  await loadAutomations();
  const rows = getState().automations;
  assert.equal(rows.length, 1);
  assert.deepEqual(rows.map((r) => r.role), ['scan']);
  assert.ok(rows.every((r) => r.name && r.recurrences.length > 0 && r.error === null && r.latestRunUrl.startsWith('https://app.devin.ai/sessions/')));

  init({ mock: true, config: { ...DEFAULT_CONFIG, scanAutomationId: 'auto-missing' } });
  await loadAutomations();
  const [row] = getState().automations;
  assert.equal(row.id, 'auto-missing');
  assert.match(row.error ?? '', /fixtures/);
  assert.equal(row.latestRunUrl, 'https://app.devin.ai/automations/missing');

  init({ mock: false });
  await loadAutomations();
  assert.deepEqual(getState().automations, [], 'nothing configured → no rows');
});

test('latestRunUrlFor: the scan automation opens the scan findings tab', () => {
  const url = 'https://app.devin.ai/sessions/a4f9cc85f6ea4bd88e05a31486491133';
  assert.equal(scanFindingsUrl(url), `${url}?tab=scan_findings&stage=unassigned`);
  assert.equal(latestRunUrlFor(url), `${url}?tab=scan_findings&stage=unassigned`);
  assert.equal(latestRunUrlFor(null), null);
  assert.equal(latestRunUrlFor(undefined), null);
});

test('loadAutomations keeps the last good row through a transient failure; a 404 (deleted) or a good response replaces it', async () => {
  const cfg = { ...DEFAULT_CONFIG, apiKey: 'k', orgId: 'org_9', scanAutomationId: 'auto-s' };
  const good = automationInfo(automation('auto-s'), 'https://app.devin.ai/sessions/run-42');
  init({ config: cfg, automations: [good] });
  const realFetch = globalThis.fetch;
  let fail: number | null = 503;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (fail === 0) throw new TypeError('fetch failed');
    if (fail) return new Response(JSON.stringify({ detail: fail === 404 ? 'gone' : 'outage' }), { status: fail });
    if (url.pathname.endsWith('/automations/auto-s')) return new Response(JSON.stringify(automation('auto-s')), { status: 200 });
    if (url.searchParams.get('automation_ids') === 'auto-s') return new Response(JSON.stringify({ items: [{ ...sess('run-43', 'alpha'), created_at: 9, parent_session_id: null }] }), { status: 200 });
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    await loadAutomations();
    assert.deepEqual(getState().automations, [good], 'transient failure does not drop the resolved run');
    assert.equal(findingUrl(getState().automations, 'sfind-1'), 'https://app.devin.ai/sessions/run-42?tab=scan_findings&stage=unassigned&finding=sfind-1');
    fail = 0;
    await loadAutomations();
    assert.deepEqual(getState().automations, [good], 'a network error is transient too');
    fail = null;
    await loadAutomations();
    assert.equal(getState().automations[0].latestRunSessionUrl, 'https://app.devin.ai/sessions/run-43');
    fail = 404;
    await loadAutomations();
    assert.match(getState().automations[0].error ?? '', /404/, 'a deleted automation is not papered over by the cache');
    assert.equal(findingUrl(getState().automations, 'sfind-1'), null);

    init({ config: cfg, automations: [] });
    fail = 503;
    await loadAutomations();
    assert.match(getState().automations[0].error ?? '', /503|outage/, 'with nothing cached the error row is kept as before');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('isTransientFailure: network errors, 5xx, 408 and 429 are transient; other 4xx are definitive', () => {
  for (const s of [500, 502, 503, 408, 429]) assert.ok(isTransientFailure(new ApiError(s, '', '')), String(s));
  for (const s of [400, 401, 403, 404, 422]) assert.ok(!isTransientFailure(new ApiError(s, '', '')), String(s));
  assert.ok(isTransientFailure(new TypeError('fetch failed')));
});

test('findingUrl: the finding selected in the scan automation\'s latest run; null without a finding id, a scan run, or with a broken scan row', () => {
  const root = 'https://app.devin.ai/sessions/a6a191b31c514fa8b47e54f3aabe3477';
  const scan = automationInfo(automation('auto-s'), root);
  assert.equal(scanFindingUrl(root, 'sfind-d1510c66ac90453985edf14e77dca1e8'), `${root}?tab=scan_findings&stage=unassigned&finding=sfind-d1510c66ac90453985edf14e77dca1e8`);
  assert.equal(findingUrl([scan], 'sfind-1'), `${root}?tab=scan_findings&stage=unassigned&finding=sfind-1`);
  assert.equal(findingUrl([scan], 'a b&c'), `${root}?tab=scan_findings&stage=unassigned&finding=a%20b%26c`, 'finding id is url-encoded');
  assert.equal(findingUrl([scan], null), null);
  assert.equal(findingUrl([scan], undefined), null);
  assert.equal(findingUrl([scan], ''), null);
  assert.equal(findingUrl([automationInfo(automation('auto-s'), null)], 'sfind-1'), null, 'scan automation never ran');
  assert.equal(findingUrl([{ ...scan, error: 'boom' }], 'sfind-1'), null, 'a failed scan row is skipped');
  assert.equal(findingUrl([], 'sfind-1'), null);
});

test('loadAutomations (live) queries the configured org only and uses the newest ROOT automation session (findings tab for the scan) as the run link', async () => {
  const cfg = { ...DEFAULT_CONFIG, apiKey: 'k', orgId: 'org_9', scanAutomationId: 'auto-s' };
  init({ config: cfg, sessions: [{ ...sess('x', 'alpha'), org_id: 'org_other' } as unknown as Session] });
  const paths: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    paths.push(url.pathname + (url.searchParams.get('automation_ids') ? `?automation_ids=${url.searchParams.get('automation_ids')}` : ''));
    if (url.pathname.endsWith('/automations/auto-s')) return new Response(JSON.stringify(automation('auto-s')), { status: 200 });
    if (url.searchParams.get('automation_ids') === 'auto-s') {
      // Newest first, like the API: the run's validate child, then the scan root, then an older root.
      return new Response(JSON.stringify({ items: [
        { ...sess('validate-child', 'alpha'), created_at: 12, parent_session_id: 'run-2' },
        { ...sess('run-2', 'alpha'), created_at: 9, parent_session_id: null },
        { ...sess('run-1', 'alpha'), created_at: 5, parent_session_id: null },
      ] }), { status: 200 });
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    await loadAutomations();
    const rows = getState().automations;
    assert.equal(rows.length, 1, 'only the scan automation is shown');
    const [scan] = rows;
    assert.equal(scan.name, 'Auto auto-s');
    assert.equal(scan.latestRunUrl, 'https://app.devin.ai/sessions/run-2?tab=scan_findings&stage=unassigned', 'the newest child is skipped in favour of the run root');
    assert.deepEqual(paths.sort(), [
      '/v3/organizations/org_9/automations/auto-s',
      '/v3/organizations/org_9/sessions?automation_ids=auto-s',
    ], 'only the configured org is consulted — never the sessions\' org_id, /organizations or /enterprise');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('loadAutomations (live) surfaces a 404 in the configured org instead of searching other orgs', async () => {
  const cfg = { ...DEFAULT_CONFIG, apiKey: 'k', orgId: 'org_A', scanAutomationId: 'auto-s' };
  init({ config: cfg, sessions: [{ ...sess('x', 'alpha'), org_id: 'org_B' } as unknown as Session] });
  const paths: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.pathname === '/v3/organizations/org_A/automations/auto-s') return new Response(JSON.stringify({ detail: 'not found' }), { status: 404 });
    return new Response(JSON.stringify({ items: [] }), { status: 200 });
  }) as typeof fetch;
  try {
    await loadAutomations();
    const [scan] = getState().automations;
    assert.match(scan.error ?? '', /404/);
    assert.ok(!paths.includes('/v3/organizations'), 'no org discovery');
    assert.ok(!paths.some((p) => p.startsWith('/v3/organizations/org_B/')), 'the sessions\' org_id is not tried');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('hasApiKey needs both the key and the org id; createApi scopes every call to the configured org', async () => {
  const saved = { [ENV_API_KEY]: process.env[ENV_API_KEY], [LEGACY_ENV_API_KEY]: process.env[LEGACY_ENV_API_KEY], [ENV_ORG_ID]: process.env[ENV_ORG_ID] };
  for (const k of Object.keys(saved)) delete process.env[k];
  const urls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ items: [], has_next_page: false }), { status: 200 });
  }) as typeof fetch;
  try {
    init({ config: { ...DEFAULT_CONFIG, apiKey: 'k', orgId: '' } });
    assert.equal(hasApiKey(), false, 'key without org id');
    init({ config: { ...DEFAULT_CONFIG, apiKey: '', orgId: 'org_9' } });
    assert.equal(hasApiKey(), false, 'org id without key');
    process.env[ENV_ORG_ID] = 'org_env';
    init({ config: { ...DEFAULT_CONFIG, apiKey: 'k', orgId: '' } });
    assert.equal(hasApiKey(), true, 'env org id counts');
    delete process.env[ENV_ORG_ID];
    init({ config: { ...DEFAULT_CONFIG, apiKey: 'k', orgId: 'org_9' } });
    assert.equal(hasApiKey(), true);
    await createApi().listSessionsByTag('alpha');
    assert.equal(urls.length, 1);
    assert.match(urls[0], /^https:\/\/api\.devin\.ai\/v3\/organizations\/org_9\/sessions\?/);
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('changeCredentials: a list / transcript response in flight for the old org cannot land after the switch, even if the new org\'s load fails', async () => {
  const saved = { [ENV_API_KEY]: process.env[ENV_API_KEY], [LEGACY_ENV_API_KEY]: process.env[LEGACY_ENV_API_KEY], [ENV_ORG_ID]: process.env[ENV_ORG_ID] };
  for (const k of Object.keys(saved)) delete process.env[k];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cou-ads-perf-org-'));
  const cached = sess('old-1', 'alpha');
  init({ configPath: path.join(dir, 'config.json'), sessions: [cached], messages: { 'old-1': [] }, automations: [{ id: 'auto-x', role: 'scan' } as unknown as AppState['automations'][number]], cursor: 1 });
  const pending = new Map<string, () => void>();
  const orgsHit: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const org = /\/organizations\/([^/]+)\//.exec(url.pathname)![1];
    orgsHit.push(org);
    if (org === 'org_new') return new Response('nope', { status: 500 });
    await new Promise<void>((r) => pending.set(url.pathname.endsWith('/messages') ? 'messages' : 'list', r));
    if (url.pathname.endsWith('/messages')) return new Response(JSON.stringify({ items: [{ message_id: 'm' }], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
    return new Response(JSON.stringify({ items: [sess('old-2', 'alpha')], end_cursor: null, has_next_page: false, total: 1 }), { status: 200 });
  }) as typeof fetch;
  try {
    const oldList = loadSessions({ quiet: true });
    setState({ messages: {} });
    const oldTranscript = loadMessages('old-1');
    setState({ messages: { 'old-1': [] } });

    assert.equal(changeCredentials({ orgId: 'org_new' }), true);
    assert.equal(getState().config.orgId, 'org_new');
    assert.deepEqual(getState().sessions, []);
    assert.deepEqual(getState().automations, []);
    assert.deepEqual(getState().messages, {});
    assert.equal(getState().cursor, 0);

    await new Promise((r) => setTimeout(r, 20)); // org_new loads fail
    pending.get('list')!();
    await oldList;
    pending.get('messages')!();
    await oldTranscript;
    assert.deepEqual(getState().sessions, [], 'stale org_old list discarded although the org_new load failed');
    assert.deepEqual(getState().messages, {}, 'stale org_old transcript not cached');
    assert.ok(orgsHit.includes('org_new'), 'the new org was loaded');
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('changeCredentials: unchanged effective key + org → config saved, nothing invalidated or reloaded; a new key for the same org invalidates like an org switch', () => {
  const saved = { [ENV_API_KEY]: process.env[ENV_API_KEY], [LEGACY_ENV_API_KEY]: process.env[LEGACY_ENV_API_KEY], [ENV_ORG_ID]: process.env[ENV_ORG_ID] };
  for (const k of Object.keys(saved)) delete process.env[k];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cou-ads-perf-org-'));
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ items: [], end_cursor: null, has_next_page: false, total: 0 }), { status: 200 });
  }) as typeof fetch;
  try {
    init({ configPath: path.join(dir, 'config.json'), sessions: [sess('a', 'alpha')], messages: { a: [] } });
    assert.equal(changeCredentials({ orgId: 'org_9', messagesEnabled: false }), false);
    assert.equal(getState().config.messagesEnabled, false);
    assert.equal(getState().sessions.length, 1);
    assert.deepEqual(Object.keys(getState().messages), ['a']);
    assert.equal(calls, 0);

    assert.equal(changeCredentials({ apiKey: 'k2' }), true);
    assert.equal(getState().config.apiKey, 'k2');
    assert.deepEqual(getState().sessions, []);
    assert.deepEqual(getState().messages, {});
    assert.ok(calls > 0, 'reloaded under the new key');
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
