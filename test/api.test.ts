import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, DevinApi, filterSuspended, isRootSession, latestRootSession } from '../src/api/devin.js';
import type { Session } from '../src/types.js';

type Route = (url: URL) => { status: number; body: unknown };

function fakeFetch(route: Route, calls: URL[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    calls.push(url);
    const { status, body } = route(url);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const sess = (id: string, status = 'suspended'): Session =>
  ({ session_id: id, status, title: id, tags: ['t'], created_at: 1, pull_requests: [] }) as unknown as Session;

test('listSessionsByTag sends tags param and follows first/after pagination under the org route', async () => {
  const calls: URL[] = [];
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch((url) => {
    assert.equal(url.searchParams.get('tags'), 'ads-performance-fix');
    assert.equal(url.searchParams.get('first'), '100');
    if (!url.searchParams.get('after')) return { status: 200, body: { items: [sess('a'), sess('b')], end_cursor: 'c1', has_next_page: true, total: 3 } };
    assert.equal(url.searchParams.get('after'), 'c1');
    return { status: 200, body: { items: [sess('c', 'running')], end_cursor: null, has_next_page: false, total: 3 } };
  }, calls));
  const all = await api.listSessionsByTag('ads-performance-fix');
  assert.equal(calls.length, 2);
  assert.deepEqual(all.map((s) => s.session_id), ['a', 'b', 'c']);
  assert.deepEqual(filterSuspended(all).map((s) => s.session_id), ['a', 'b'], 'suspended filter is client-side');
  assert.ok(calls.every((u) => u.pathname === '/v3/organizations/org_1/sessions'));
});

test('403 surfaces as ApiError with status and detail', async () => {
  const api = new DevinApi('bad', 'org_1', 'https://x.test/v3', fakeFetch(() => ({ status: 403, body: { detail: 'Unauthorized' } })));
  await assert.rejects(api.listSessionsByTag('t'), (e: unknown) => e instanceof ApiError && e.status === 403 && e.detail === 'Unauthorized');
});

test('sends bearer auth header', async () => {
  let auth = '';
  const f = (async (_u: string | URL | Request, init?: RequestInit) => {
    auth = String((init?.headers as Record<string, string>).Authorization);
    return new Response(JSON.stringify({ items: [], has_next_page: false, end_cursor: null, total: 0 }), { status: 200 });
  }) as typeof fetch;
  await new DevinApi('secret-key', 'org_1', 'https://x.test/v3', f).listSessionsByTag('t');
  assert.equal(auth, 'Bearer secret-key');
});

test('validateKey: all endpoints 200 → four passing checks, all under the org route', async () => {
  const calls: URL[] = [];
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch((url) => {
    if (url.pathname.endsWith('/messages')) return { status: 200, body: { items: [], has_next_page: false, end_cursor: null, total: null } };
    if (url.pathname.endsWith('/automations')) return { status: 200, body: { items: [{ automation_id: 'auto-1' }], has_next_page: false, end_cursor: null, total: 1 } };
    return { status: 200, body: { items: [sess('a')], has_next_page: false, end_cursor: null, total: 10 } };
  }, calls));
  const checks = await api.validateKey('tag');
  assert.deepEqual(checks.map((c) => [c.id, c.ok]), [['list', true], ['messages', true], ['tagFilter', true], ['automations', true]]);
  assert.equal(checks[2].detail, '10 tagged session(s)');
  assert.deepEqual(calls.map((u) => u.pathname), [
    '/v3/organizations/org_1/sessions',
    '/v3/organizations/org_1/sessions/a/messages',
    '/v3/organizations/org_1/sessions',
    '/v3/organizations/org_1/automations',
  ]);
  assert.ok(calls.every((u) => u.searchParams.get('first') === '1' && !u.searchParams.has('limit')));
});

test('validateKey: automations 403 (no View automations) → only that check fails', async () => {
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch((url) => {
    if (url.pathname.endsWith('/automations')) return { status: 403, body: { detail: 'Forbidden' } };
    return { status: 200, body: { items: [sess('a')], has_next_page: false, end_cursor: null, total: 1 } };
  }));
  const checks = await api.validateKey('tag');
  assert.deepEqual(checks.map((c) => c.ok), [true, true, true, false]);
  assert.equal(checks[3].httpStatus, 403);
});

test('validateKey: list 403 → list fails, others skipped', async () => {
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch(() => ({ status: 403, body: { detail: 'Unauthorized' } })));
  const checks = await api.validateKey('tag');
  assert.equal(checks[0].ok, false);
  assert.equal(checks[0].httpStatus, 403);
  assert.ok(checks[1].skipped && checks[2].skipped && checks[3].skipped);
  assert.equal(checks.length, 4);
});

test('validateKey: only messages 403 → messages fails, list + tag pass', async () => {
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch((url) => {
    if (url.pathname.endsWith('/messages')) return { status: 403, body: { detail: 'Unauthorized' } };
    return { status: 200, body: { items: [sess('a')], has_next_page: false, end_cursor: null, total: 1 } };
  }));
  const checks = await api.validateKey('tag');
  assert.deepEqual(checks.map((c) => c.ok), [true, false, true, true]);
  assert.equal(checks[1].httpStatus, 403);
});

test('sendMessage POSTs {message} to /sessions/{id}/messages and returns the updated session', async () => {
  let seen: { url: string; method: string | undefined; body: unknown; contentType: string } | null = null;
  const f = (async (u: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    seen = { url: String(u), method: init?.method, body: JSON.parse(String(init?.body)), contentType: headers['Content-Type'] };
    return new Response(JSON.stringify(sess('devin-abc', 'working')), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const updated = await new DevinApi('k', 'org_1', 'https://x.test/v3/', f).sendMessage('devin-abc', 'please also add a test');
  assert.deepEqual(seen, {
    url: 'https://x.test/v3/organizations/org_1/sessions/devin-abc/messages',
    method: 'POST',
    body: { message: 'please also add a test' },
    contentType: 'application/json',
  });
  assert.equal(updated.session_id, 'devin-abc');
  assert.equal(updated.status, 'working');
});

test('setTags PUTs {tags} to /sessions/{id}/tags and returns the tags the API now reports', async () => {
  let seen: { url: string; method: string | undefined; body: unknown } | null = null;
  const f = (async (u: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(u), method: init?.method, body: JSON.parse(String(init?.body)) };
    return new Response(JSON.stringify({ tags: ['finding:f1', 'completed-perf-fix'] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const tags = await new DevinApi('k', 'org_1', 'https://x.test/v3/', f).setTags('devin-abc', ['finding:f1', 'completed-perf-fix']);
  assert.deepEqual(seen, { url: 'https://x.test/v3/organizations/org_1/sessions/devin-abc/tags', method: 'PUT', body: { tags: ['finding:f1', 'completed-perf-fix'] } });
  assert.deepEqual(tags, ['finding:f1', 'completed-perf-fix']);
});

test('setTags surfaces API errors', async () => {
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch(() => ({ status: 403, body: { detail: 'Forbidden' } })));
  await assert.rejects(api.setTags('devin-abc', []), (e: unknown) => e instanceof ApiError && e.status === 403);
});

test('sendMessage surfaces API errors', async () => {
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch(() => ({ status: 404, body: { detail: 'Session not found' } })));
  await assert.rejects(api.sendMessage('nope', 'hi'), (e: unknown) => e instanceof ApiError && e.status === 404 && e.detail === 'Session not found');
});

test('getAutomation uses the configured org only — no /organizations discovery, no /enterprise', async () => {
  const calls: URL[] = [];
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch((url) => {
    if (url.pathname === '/v3/organizations/org_1/automations/auto-abc') {
      return { status: 200, body: { automation_id: 'auto-abc', name: 'Scan', enabled: true, triggers: [], last_invocation: null } };
    }
    return { status: 404, body: { detail: 'nope' } };
  }, calls));
  const a = await api.getAutomation('auto-abc');
  assert.equal(a.name, 'Scan');
  assert.deepEqual(calls.map((u) => u.pathname), ['/v3/organizations/org_1/automations/auto-abc']);
});

test('every route is prefixed with the URL-encoded org id and a trailing slash on the base is tolerated', async () => {
  const calls: URL[] = [];
  const api = new DevinApi('k', 'org/we ird', 'https://x.test/v3/', fakeFetch(() => ({ status: 200, body: { items: [], has_next_page: false, tags: [] } }), calls));
  await api.listSessionsByTag('t');
  await api.getSession('s1');
  await api.listMessages('s1');
  await api.setTags('s1', []);
  assert.deepEqual(calls.map((u) => u.pathname), [
    '/v3/organizations/org%2Fwe%20ird/sessions',
    '/v3/organizations/org%2Fwe%20ird/sessions/s1',
    '/v3/organizations/org%2Fwe%20ird/sessions/s1/messages',
    '/v3/organizations/org%2Fwe%20ird/sessions/s1/tags',
  ]);
  assert.ok(calls.every((u) => !u.pathname.includes('/enterprise')));
});

test('isRootSession / latestRootSession: only an explicit null parent_session_id is a root; tags never decide', () => {
  const root = { ...sess('root'), parent_session_id: null, tags: ['ads-performance-dispatch'], created_at: 10 };
  const child = { ...sess('child'), parent_session_id: 'root', tags: ['ads-performance-fix', 'finding:sfind-1'], created_at: 20 };
  const grandchild = { ...sess('gc'), parent_session_id: 'child', tags: [], created_at: 30 };
  assert.ok(isRootSession(root));
  assert.ok(!isRootSession(child));
  assert.ok(!isRootSession(grandchild), 'a parent id means child, whatever the tags');
  assert.ok(!isRootSession({ ...sess('x'), parent_session_id: 'p', tags: ['ads-performance-dispatch'] }), 'parent id wins over a dispatch tag');
  assert.ok(!isRootSession({ ...sess('no-field'), tags: ['ads-performance-dispatch'] }), 'no parent field: unknowable, so not a root even with a dispatch tag');
  assert.ok(!isRootSession({ ...sess('no-field-untagged'), tags: [] }), 'no parent field: an untagged scan validate child must not become the root');
  assert.equal(latestRootSession([{ ...sess('legacy-child'), created_at: 40, tags: [] }, { ...sess('legacy-root'), created_at: 20, tags: [] }]), null, 'a payload without parent ids yields no root (caller falls back to the automation page)');
  assert.equal(latestRootSession([grandchild, child, root])?.session_id, 'root', 'the newest session is a child; the root still wins');
  const older = { ...root, session_id: 'older-root', created_at: 5 };
  assert.equal(latestRootSession([older, child, root, grandchild])?.session_id, 'root');
  assert.equal(latestRootSession([child, grandchild]), null);
  assert.equal(latestRootSession([]), null);
});

test('latestAutomationSession returns the newest ROOT session of the run, skipping the children the run spawned', async () => {
  // A scan's `/sessions?automation_ids=` lists the scan root plus every investigate/validate child it created (newest first).
  const calls: URL[] = [];
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch(() => ({
    status: 200,
    body: {
      items: [
        { ...sess('validate-2'), created_at: 40, parent_session_id: 'scan-root', tags: [], url: 'u-v2' },
        { ...sess('aggregation'), created_at: 30, parent_session_id: 'scan-root', tags: [], url: 'u-agg' },
        { ...sess('scan-root'), created_at: 20, parent_session_id: null, tags: [], url: 'u-root' },
        { ...sess('old-root'), created_at: 10, parent_session_id: null, tags: [], url: 'u-old' },
      ],
      has_next_page: false,
    },
  }), calls));
  const latest = await api.latestAutomationSession('auto-scan');
  assert.equal(latest?.session_id, 'scan-root');
  assert.equal(calls.length, 1);
});

test('latestAutomationSession pages on until a root shows up, then stops (pages are newest first)', async () => {
  const calls: URL[] = [];
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch((url) => {
    const cursor = url.searchParams.get('after');
    if (!cursor) return { status: 200, body: { items: [{ ...sess('c1'), created_at: 50, parent_session_id: 'r' }, { ...sess('c2'), created_at: 40, parent_session_id: 'r' }], end_cursor: 'p2', has_next_page: true } };
    if (cursor === 'p2') return { status: 200, body: { items: [{ ...sess('c3'), created_at: 30, parent_session_id: 'r' }, { ...sess('r'), created_at: 20, parent_session_id: null }], end_cursor: 'p3', has_next_page: true } };
    return { status: 200, body: { items: [{ ...sess('r-old'), created_at: 10, parent_session_id: null }], end_cursor: null, has_next_page: false } };
  }, calls));
  const latest = await api.latestAutomationSession('auto-abc');
  assert.equal(latest?.session_id, 'r');
  assert.deepEqual(calls.map((u) => u.searchParams.get('after')), [null, 'p2'], 'the third (older) page is never fetched');
});

test('latestAutomationSession filters by automation_ids and returns the newest session', async () => {
  const calls: URL[] = [];
  const api = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch(() => ({
    status: 200,
    body: { items: [{ ...sess('old'), created_at: 10, url: 'u-old', parent_session_id: null }, { ...sess('new'), created_at: 20, url: 'u-new', parent_session_id: null }], has_next_page: false },
  }), calls));
  const latest = await api.latestAutomationSession('auto-abc');
  assert.equal(latest?.session_id, 'new');
  assert.equal(calls[0].pathname, '/v3/organizations/org_1/sessions');
  assert.equal(calls[0].searchParams.get('automation_ids'), 'auto-abc');
  const empty = new DevinApi('k', 'org_1', 'https://x.test/v3', fakeFetch(() => ({ status: 200, body: { items: [] } })));
  assert.equal(await empty.latestAutomationSession('auto-abc'), null);
});
