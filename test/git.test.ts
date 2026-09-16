import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { absoluteRepoPath, checkoutPlan, checkoutPr, originMatches, parsePrUrl, preflight, repoMappingWarning, resolveRepoPath, withRepoMapping, type ExecFn, type PrRef } from '../src/git.js';

test('parsePrUrl accepts GitHub PR URLs and rejects others', () => {
  assert.deepEqual(parsePrUrl('https://github.com/COG-GTM/metamask-mobile/pull/4242'), {
    owner: 'COG-GTM', repo: 'metamask-mobile', number: 4242, url: 'https://github.com/COG-GTM/metamask-mobile/pull/4242',
  });
  assert.equal(parsePrUrl('https://github.com/a/b/pull/7/files')?.number, 7);
  assert.equal(parsePrUrl('https://github.com/a/b/issues/7'), null);
  assert.equal(parsePrUrl('https://gitlab.com/a/b/-/merge_requests/1'), null);
  assert.equal(parsePrUrl(''), null);
  assert.equal(parsePrUrl(undefined), null);
});

test('originMatches handles ssh, https, ssh:// forms, .git suffix and case', () => {
  for (const u of [
    'git@github.com:COG-GTM/metamask-mobile.git',
    'git@github.com:cog-gtm/metamask-mobile',
    'https://github.com/COG-GTM/metamask-mobile.git',
    'https://user@github.com/COG-GTM/metamask-mobile',
    'ssh://git@github.com/COG-GTM/metamask-mobile.git',
    'ssh://git@github.com:22/COG-GTM/metamask-mobile',
  ]) assert.ok(originMatches(u, 'COG-GTM/metamask-mobile'), u);
  assert.equal(originMatches('git@github.com:someone-else/metamask-mobile.git', 'COG-GTM/metamask-mobile'), false);
  assert.equal(originMatches('https://gitlab.com/COG-GTM/metamask-mobile.git', 'COG-GTM/metamask-mobile'), false);
});

const pr: PrRef = { owner: 'acme', repo: 'widgets', number: 7, url: 'https://github.com/acme/widgets/pull/7' };

test('checkoutPlan is plain git (no gh): fetch pull/N/head onto pr-N; an existing branch is fast-forwarded not recreated', () => {
  assert.deepEqual(checkoutPlan(pr, false), [
    ['git', 'fetch', 'origin', 'pull/7/head'],
    ['git', 'checkout', '-b', 'pr-7', 'FETCH_HEAD'],
  ]);
  assert.deepEqual(checkoutPlan(pr, true), [
    ['git', 'fetch', 'origin', 'pull/7/head'],
    ['git', 'checkout', 'pr-7'],
    ['git', 'merge', '--ff-only', 'FETCH_HEAD'],
  ]);
});

function fakeExec(overrides: Record<string, { code: number; stdout?: string }>): ExecFn {
  return (cmd, args) => {
    const key = [cmd, ...args].join(' ');
    const hit = Object.entries(overrides).find(([k]) => key.startsWith(k));
    return hit ? { code: hit[1].code, stdout: hit[1].stdout ?? '', stderr: '' } : { code: 0, stdout: '', stderr: '' };
  };
}

test('preflight reports dirty tree and origin mismatch; checkoutPr refuses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-pf-'));
  const exec = fakeExec({
    'git config --get remote.origin.url': { code: 0, stdout: 'git@github.com:other/widgets.git\n' },
    'git status --porcelain': { code: 0, stdout: ' M file.ts\n' },
    'git rev-parse --abbrev-ref HEAD': { code: 0, stdout: 'main\n' },
    'git rev-parse --verify': { code: 1 },
  });
  const pf = preflight(dir, pr, exec);
  assert.equal(pf.isGitRepo, true);
  assert.equal(pf.originMatches, false);
  assert.equal(pf.clean, false);
  assert.ok(pf.errors.some((e) => /uncommitted/.test(e)));
  assert.ok(pf.errors.some((e) => /does not match/.test(e)));
  const ran: string[] = [];
  const res = await checkoutPr({ dir, pr, onLine: () => {}, exec, run: async (c, a) => (ran.push([c, ...a].join(' ')), 0) });
  assert.equal(res.ok, false);
  assert.match(res.message, /^refused/);
  assert.deepEqual(ran, [], 'no commands run when preflight fails');
});

test('checkoutPr runs the git plan; a git failure is reported; HEAD is verified afterwards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-fb-'));
  let head = 'main';
  const base = fakeExec({
    'git config --get remote.origin.url': { code: 0, stdout: 'https://github.com/acme/widgets.git\n' },
    'git status --porcelain': { code: 0, stdout: '' },
    'git rev-parse --verify': { code: 1 },
  });
  const exec: ExecFn = (cmd, args, opts) =>
    [cmd, ...args].join(' ') === 'git rev-parse --abbrev-ref HEAD' ? { code: 0, stdout: `${head}\n`, stderr: '' } : base(cmd, args, opts);
  const ran: string[] = [];
  const lines: string[] = [];
  const res = await checkoutPr({
    dir, pr, exec, onLine: (l) => lines.push(l),
    run: async (c, a) => {
      ran.push([c, ...a].join(' '));
      if (a[0] === 'checkout') head = 'pr-7';
      return 0;
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(ran, ['git fetch origin pull/7/head', 'git checkout -b pr-7 FETCH_HEAD']);
  assert.ok(ran.every((c) => c.startsWith('git ')), 'gh is never invoked');
  assert.match(res.message, /checked out pr-7/);

  head = 'main';
  const failed = await checkoutPr({ dir, pr, exec, onLine: () => {}, run: async () => 1 });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /^git fetch failed/);

  // Commands "succeed" but leave HEAD elsewhere: refuse rather than launch on the wrong branch.
  head = 'feature/source-branch';
  const wrong = await checkoutPr({ dir, pr, exec, onLine: () => {}, run: async () => 0 });
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /expected to be on pr-7 .* HEAD is feature\/source-branch/);
});

test('resolveRepoPath: only explicit mappings (case-insensitive); nothing is guessed from a root directory', () => {
  assert.equal(resolveRepoPath('ACME/Widgets', { repos: { 'acme/widgets': '/explicit' } }), '/explicit');
  assert.equal(resolveRepoPath('acme/widgets', { repos: {} }), null);
  assert.equal(resolveRepoPath('acme/missing', { repos: { 'acme/widgets': '/explicit' } }), null);
});

test('withRepoMapping: a differently-cased key for the same repo is replaced, so the lookup sees the new path', () => {
  const repos = withRepoMapping({ 'cog-gtm/galaxy': '/old', 'other/repo': '/o' }, 'COG-GTM/galaxy', '/new');
  assert.deepEqual(repos, { 'other/repo': '/o', 'COG-GTM/galaxy': '/new' });
  assert.equal(resolveRepoPath('cog-gtm/galaxy', { repos }), '/new');
});

test('absoluteRepoPath: ~ expands to HOME and relative paths are pinned to the cwd at save time', () => {
  assert.equal(absoluteRepoPath('~/dev/galaxy', '/home/alice', '/work'), '/home/alice/dev/galaxy');
  assert.equal(absoluteRepoPath('~', '/home/alice', '/work'), '/home/alice');
  assert.equal(absoluteRepoPath('../galaxy', '/home/alice', '/work/tools'), '/work/galaxy');
  assert.equal(absoluteRepoPath(' /abs/galaxy/ ', '/home/alice', '/work'), '/abs/galaxy');
  assert.equal(absoluteRepoPath('~galaxy', '/home/alice', '/work'), '/work/~galaxy');
  assert.equal(absoluteRepoPath('~/dev/galaxy'), path.join(os.homedir(), 'dev/galaxy'), 'default home is os.homedir(), not cwd');
});

test('repoMappingWarning: not a git repo, origin mismatch, or fine', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-map-'));
  const okExec = fakeExec({ 'git config --get remote.origin.url': { code: 0, stdout: 'https://github.com/acme/widgets.git\n' } });
  const badExec = fakeExec({ 'git config --get remote.origin.url': { code: 0, stdout: 'https://github.com/fork/widgets.git\n' } });
  const notRepo = fakeExec({ 'git rev-parse --is-inside-work-tree': { code: 128 } });
  assert.equal(repoMappingWarning('acme/widgets', dir, okExec), null);
  assert.match(repoMappingWarning('acme/widgets', dir, badExec) ?? '', /origin https:\/\/github.com\/fork\/widgets.git ≠ acme\/widgets/);
  assert.equal(repoMappingWarning('acme/widgets', dir, notRepo), 'not a git repo');
  assert.equal(repoMappingWarning('acme/widgets', path.join(dir, 'missing')), 'not a git repo');
});

test('checkoutPr end-to-end against a local bare repo exposing refs/pull/7/head', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-e2e-'));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const work = path.join(base, 'work');
  git(base, 'init', '-q', '--bare', origin);
  git(base, 'init', '-q', '-b', 'main', seed);
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'main');
  git(seed, 'push', '-q', origin, 'main');
  git(seed, 'checkout', '-q', '-b', 'fix');
  fs.writeFileSync(path.join(seed, 'fix.txt'), 'fix');
  git(seed, 'add', 'fix.txt');
  git(seed, 'commit', '-q', '-m', 'PR commit');
  const prSha = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', origin, 'fix:refs/pull/7/head');
  git(base, 'clone', '-q', origin, work);
  // Configured origin looks like GitHub (so matching passes) but fetches are redirected to the local bare repo.
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
  git(work, 'config', `url.file://${origin}.insteadOf`, 'https://github.com/acme/widgets.git');

  const lines: string[] = [];
  const first = await checkoutPr({ dir: work, pr, onLine: (l) => lines.push(l) });
  assert.equal(first.ok, true, lines.join('\n'));
  assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'pr-7');
  assert.equal(git(work, 'rev-parse', 'HEAD'), prSha);

  // The PR gains a commit upstream (e.g. pushed by a cloud session); re-checkout fast-forwards the local branch.
  fs.writeFileSync(path.join(seed, 'fix2.txt'), 'fix2');
  git(seed, 'add', 'fix2.txt');
  git(seed, 'commit', '-q', '-m', 'PR follow-up');
  const prSha2 = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', '-f', origin, 'fix:refs/pull/7/head');

  git(work, 'checkout', '-q', 'main');
  const again = await checkoutPr({ dir: work, pr, onLine: (l) => lines.push(l) });
  assert.equal(again.ok, true, lines.join('\n'));
  assert.ok(again.preflight.branchExists);
  assert.ok(lines.some((l) => /already exists/.test(l)));
  assert.equal(git(work, 'rev-parse', '--abbrev-ref', 'HEAD'), 'pr-7');
  assert.equal(git(work, 'rev-parse', 'HEAD'), prSha2, 'existing pr-7 fast-forwarded to the new PR head');

  // A diverged local branch is not clobbered: the fast-forward refuses and the result is not ok.
  git(work, 'commit', '-q', '--allow-empty', '-m', 'local only');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'upstream only');
  git(seed, 'push', '-q', '-f', origin, 'fix:refs/pull/7/head');
  const localSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', 'main');
  const diverged = await checkoutPr({ dir: work, pr, onLine: (l) => lines.push(l) });
  assert.equal(diverged.ok, false);
  assert.match(diverged.message, /^git merge failed/);
  assert.equal(git(work, 'rev-parse', 'pr-7'), localSha, 'local commits preserved');
  git(work, 'checkout', '-q', 'pr-7');

  fs.writeFileSync(path.join(work, 'dirty.txt'), 'x');
  const dirty = await checkoutPr({ dir: work, pr, onLine: () => {} });
  assert.equal(dirty.ok, false);
  assert.match(dirty.message, /uncommitted/);
});
