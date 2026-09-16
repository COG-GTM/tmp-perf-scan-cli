import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { splitArgs } from './format.js';
import type { Config } from './types.js';

export interface LaunchSpec {
  cmd: string;
  args: string[];
  cwd: string;
  promptFile: string;
  /** Private temp dir holding `promptFile`; removed by `runInteractive` / `discardLaunchSpec`. */
  tmpDir: string;
}

/** An interactive `devin` REPL in `cwd`, opened on `prompt` (written to a private temp file) plus the user's extra args. */
export function buildLaunchSpec(prompt: string, cwd: string, config: Pick<Config, 'devinExtraArgs'>, tmpDir: string = os.tmpdir()): LaunchSpec {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'cou-ads-perf-'));
  const promptFile = path.join(dir, 'prompt.md');
  try {
    fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { cmd: 'devin', args: ['--prompt-file', promptFile, ...splitArgs(config.devinExtraArgs || '')], cwd, promptFile, tmpDir: dir };
}

/** Remove the spec's prompt file and its temp dir (no-op if already gone). */
export function discardLaunchSpec(spec: Pick<LaunchSpec, 'tmpDir'>): void {
  fs.rmSync(spec.tmpDir, { recursive: true, force: true });
}

/**
 * Suspend the TUI, hand the terminal to the child, and resume when it exits.
 * `suspend` must fully release stdin (Ink unmount) and `resume` re-render the app.
 * The prompt file is discarded once the child has exited (or failed to start).
 */
export function runInteractive(
  spec: LaunchSpec,
  hooks: { suspend: () => void; resume: () => void },
  spawn: (cmd: string, args: string[], cwd: string) => { status: number | null; error?: Error } = (cmd, args, cwd) =>
    spawnSync(cmd, args, { cwd, stdio: 'inherit', env: process.env }),
): number {
  hooks.suspend();
  try {
    process.stdout.write('\x1b[2J\x1b[H');
    const r = spawn(spec.cmd, spec.args, spec.cwd);
    return r.status ?? (r.error ? 127 : 1);
  } finally {
    try {
      discardLaunchSpec(spec);
    } finally {
      hooks.resume();
    }
  }
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function editInEditor(initial: string, hooks: { suspend: () => void; resume: () => void }): string | null {
  const editor = process.env.VISUAL || process.env.EDITOR;
  if (!editor) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cou-ads-perf-edit-'));
  const file = path.join(dir, 'playbook.md');
  fs.writeFileSync(file, initial, { mode: 0o600 });
  const [cmd, ...pre] = splitArgs(editor);
  hooks.suspend();
  let r: { status: number | null };
  try {
    r = spawnSync(cmd, [...pre, file], { stdio: 'inherit' });
  } finally {
    hooks.resume();
  }
  try {
    if (r.status !== 0) return null;
    return fs.readFileSync(file, 'utf8').replace(/\n$/, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
