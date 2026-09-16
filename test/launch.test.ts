import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildLaunchSpec, runInteractive, shellQuote } from '../src/launch.js';

test('buildLaunchSpec writes the prompt to a private file and opens `devin` on it in cwd, plus the configured extra args', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-test-'));
  const spec = buildLaunchSpec('do the thing\n', '/work/repo', { devinExtraArgs: '--model opus --permission-mode "accept edits"' }, tmp);
  assert.equal(spec.cmd, 'devin');
  assert.equal(spec.cwd, '/work/repo');
  assert.deepEqual(spec.args, ['--prompt-file', spec.promptFile, '--model', 'opus', '--permission-mode', 'accept edits']);
  assert.ok(spec.promptFile.startsWith(tmp));
  assert.equal(fs.readFileSync(spec.promptFile, 'utf8'), 'do the thing\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(spec.promptFile).mode & 0o777, 0o600);
  assert.deepEqual(buildLaunchSpec('p', '/w', { devinExtraArgs: '' }, tmp).args.slice(0, 1), ['--prompt-file']);
});

test('runInteractive suspends the TUI around the child and resumes it afterwards, returning the exit code', () => {
  const events: string[] = [];
  const hooks = { suspend: () => events.push('suspend'), resume: () => events.push('resume') };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-run-'));
  const spec = { cmd: 'devin', args: ['--prompt-file', '/tmp/p.md'], cwd: '/work/repo', promptFile: '/tmp/p.md', tmpDir };
  const code = runInteractive(spec, hooks, (cmd, args, cwd) => {
    events.push(`spawn ${cmd} ${args.join(' ')} in ${cwd}`);
    return { status: 3 };
  });
  assert.equal(code, 3);
  assert.deepEqual(events, ['suspend', 'spawn devin --prompt-file /tmp/p.md in /work/repo', 'resume']);
  assert.equal(fs.existsSync(tmpDir), false, 'the prompt dir is removed once the child exits');
  assert.equal(runInteractive(spec, hooks, () => ({ status: null, error: new Error('ENOENT') })), 127, 'a missing binary reads as 127');
  assert.equal(runInteractive(spec, hooks, () => ({ status: null })), 1, 'killed by signal reads as 1');
  events.length = 0;
  assert.throws(() => runInteractive(spec, hooks, () => { throw new Error('boom'); }), /boom/);
  assert.deepEqual(events, ['suspend', 'resume'], 'the TUI comes back even if spawning throws');
});

test('a real launch spec leaves nothing behind in the temp dir after the child exits, even a failed one', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-clean-'));
  const hooks = { suspend: () => {}, resume: () => {} };
  const ok = buildLaunchSpec('p', '/w', { devinExtraArgs: '' }, tmp);
  assert.ok(fs.existsSync(ok.promptFile));
  runInteractive(ok, hooks, () => ({ status: 0 }));
  assert.equal(fs.existsSync(ok.tmpDir), false);

  const thrown = buildLaunchSpec('p', '/w', { devinExtraArgs: '' }, tmp);
  assert.throws(() => runInteractive(thrown, hooks, () => { throw new Error('spawn failed'); }), /spawn failed/);
  assert.equal(fs.existsSync(thrown.tmpDir), false);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('shellQuote single-quotes and escapes embedded quotes', () => {
  assert.equal(shellQuote('plain'), `'plain'`);
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
});
