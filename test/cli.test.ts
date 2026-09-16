import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, pickSession } from '../src/cli.js';
import { RECORD_CLOSE, RECORD_OPEN } from '../src/remediation.js';
import type { Message, Session } from '../src/types.js';

test('parseArgs: defaults to the TUI with no flags', () => {
  assert.deepEqual(parseArgs([]), { command: 'tui', all: false, mock: false, json: false, print: false });
});

test('parseArgs: subcommands and flags', () => {
  assert.equal(parseArgs(['list']).command, 'list');
  assert.equal(parseArgs(['setup']).command, 'setup');
  assert.equal(parseArgs(['--help']).command, 'help');
  const a = parseArgs(['list', '--tag', 'other-tag', '--all', '--json', '--mock', '--config', '/x/cfg.json']);
  assert.deepEqual(a, { command: 'list', tag: 'other-tag', all: true, json: true, mock: true, print: false, config: '/x/cfg.json' });
  assert.equal(parseArgs(['--tag=abc']).tag, 'abc');
  assert.equal(parseArgs(['-t', 'abc', '-a']).all, true);
});

test('parseArgs: rejects unknown args and missing values', () => {
  assert.throws(() => parseArgs(['--wat']), /unknown argument/);
  assert.throws(() => parseArgs(['--tag']), /missing value/);
  assert.throws(() => parseArgs(['list', 'edcaf5e6']), /unknown argument/, 'positional only after pr/open');
});

test('parseArgs: pr / open take an optional session positional and --print', () => {
  assert.deepEqual(parseArgs(['pr']), { command: 'pr', all: false, mock: false, json: false, print: false });
  const a = parseArgs(['pr', 'edcaf5e6', '--print', '--mock']);
  assert.equal(a.command, 'pr');
  assert.equal(a.session, 'edcaf5e6');
  assert.equal(a.print, true);
  assert.equal(parseArgs(['open', '-p', 'devin-abc']).session, 'devin-abc');
  assert.throws(() => parseArgs(['pr', 'one', 'two']), /unknown argument/);
});

const sess = (id: string, created_at: number, pr?: string): Session =>
  ({ session_id: id, title: id, status: 'suspended', url: `https://app.devin.ai/sessions/${id}`, tags: [], pull_requests: pr ? [{ pr_url: pr, pr_state: 'open' }] : [], structured_output: null, created_at }) as unknown as Session;

const picked = async (sessions: Session[], wanted: string | undefined, load: Parameters<typeof pickSession>[2] = null) => {
  const r = await pickSession(sessions, wanted, load);
  if ('error' in r) throw new Error(r.error);
  return r;
};
const pickErr = async (sessions: Session[], wanted: string | undefined, load: Parameters<typeof pickSession>[2] = null) => {
  const r = await pickSession(sessions, wanted, load);
  if (!('error' in r)) throw new Error(`expected an error, picked ${r.session.session_id}`);
  return r.error;
};

test('pickSession: id prefix (with or without devin-), ambiguity, and newest-with-PR default', async () => {
  const sessions = [sess('aaaa1111', 1, 'https://github.com/o/r/pull/1'), sess('aaaa2222', 3), sess('bbbb3333', 2, 'https://github.com/o/r/pull/3')];
  assert.equal((await picked(sessions, 'bbbb')).session.session_id, 'bbbb3333');
  const noPr = await picked(sessions, 'devin-aaaa2');
  assert.equal(noPr.session.session_id, 'aaaa2222');
  assert.equal(noPr.pr, null);
  assert.match(await pickErr(sessions, 'aaaa'), /ambiguous/);
  assert.match(await pickErr(sessions, 'zzzz'), /no tagged session/);
  const def = await picked(sessions, undefined);
  assert.equal(def.session.session_id, 'bbbb3333', 'newest PR-backed, skipping the newer PR-less one');
  assert.equal(def.pr?.pr_url, 'https://github.com/o/r/pull/3');
  assert.match(await pickErr([sess('cccc', 1)], undefined), /no session with a PR/);
});

test('pickSession: falls back to a transcript-only pr_opened record, newest first', async () => {
  const record = {
    record_version: 1,
    finding_id: 'sfind-1',
    scan_id: 'scan-1',
    repo: 'o/r',
    severity: 'high',
    category: null,
    title: 't',
    issue: 'i',
    suggested_improvement: 's',
    additional_context: '',
    files: [],
    status: 'pr_opened',
    pr_url: 'https://github.com/o/r/pull/9',
    blocked_reason: null,
  };
  const block = `${RECORD_OPEN}\n${JSON.stringify(record)}\n${RECORD_CLOSE}`;
  const fetched: string[] = [];
  const load = async (id: string): Promise<Message[]> => {
    fetched.push(id);
    const message = id === 'newer' ? block : 'still working';
    return [{ event_id: 'e', source: 'devin', message, created_at: 1, username: null, user_id: null, origin: null }];
  };
  const sessions = [sess('older', 1, 'https://github.com/o/r/pull/1'), sess('newer', 2), sess('newest', 3)];

  const explicit = await picked(sessions, 'newer', load);
  assert.equal(explicit.pr?.pr_url, 'https://github.com/o/r/pull/9', 'explicit session reads its transcript');

  fetched.length = 0;
  const def = await picked(sessions, undefined, load);
  assert.equal(def.session.session_id, 'newer', 'transcript-backed PR beats an older API-attached one');
  assert.deepEqual(fetched, ['newest', 'newer'], 'only sessions newer than the hit are fetched');

  fetched.length = 0;
  assert.equal((await picked(sessions, undefined, null)).session.session_id, 'older', 'transcripts disabled: API/structured fast path only');
  assert.deepEqual(fetched, []);

  const failing = async (): Promise<Message[]> => {
    throw new Error('boom');
  };
  assert.equal((await picked(sessions, 'newer', failing)).pr, null, 'transcript errors degrade to no PR');
});
