import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { Config } from './types.js';

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export function parsePrUrl(url: string | null | undefined): PrRef | null {
  if (!url) return null;
  const m = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(url.trim());
  if (!m) return null;
  return { owner: m[1], repo: m[2].replace(/\.git$/i, ''), number: Number(m[3]), url: url.trim() };
}

export function ownerRepo(pr: PrRef): string {
  return `${pr.owner}/${pr.repo}`;
}

export function originMatches(originUrl: string, ownerRepoName: string): boolean {
  const m = /^(?:git@github\.com:|https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(
    originUrl.trim(),
  );
  if (!m) return false;
  return `${m[1]}/${m[2]}`.toLowerCase() === ownerRepoName.toLowerCase();
}

export type OriginMatcher = (originUrl: string, ownerRepoName: string) => boolean;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type ExecFn = (cmd: string, args: string[], opts?: { cwd?: string }) => ExecResult;

export const defaultExec: ExecFn = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8' });
  return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout || '', stderr: r.stderr || r.error?.message || '' };
};

export function commandOnPath(cmd: string, exec: ExecFn = defaultExec): boolean {
  return exec(process.platform === 'win32' ? 'where' : 'which', [cmd]).code === 0;
}

export function isGitRepo(dir: string, exec: ExecFn = defaultExec): boolean {
  return fs.existsSync(dir) && exec('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir }).code === 0;
}

export function originUrlOf(dir: string, exec: ExecFn = defaultExec): string | null {
  const r = exec('git', ['config', '--get', 'remote.origin.url'], { cwd: dir });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

export const OWNER_REPO_RE = /^[^/\s]+\/[^/\s]+$/;

/** Why a repo mapping may not work (not a git repo, origin points elsewhere); null when it looks right. */
export function repoMappingWarning(ownerRepoName: string, dir: string, exec: ExecFn = defaultExec): string | null {
  if (!isGitRepo(dir, exec)) return 'not a git repo';
  const origin = originUrlOf(dir, exec);
  return origin && originMatches(origin, ownerRepoName) ? null : `origin ${origin ?? '(none)'} ≠ ${ownerRepoName}`;
}

/** Mappings must survive launching the CLI from another directory: `~` is expanded and relative paths are pinned to the cwd at save time. */
export function absoluteRepoPath(input: string, home: string = os.homedir(), cwd: string = process.cwd()): string {
  const p = input.trim();
  if (p === '~' || p.startsWith('~/')) return path.resolve(home, p.slice(2));
  return path.resolve(cwd, p);
}

/** `repos` with `ownerRepoName → dir` set, replacing any differently-cased key for the same repo so the case-insensitive lookup has one candidate. */
export function withRepoMapping(repos: Record<string, string>, ownerRepoName: string, dir: string): Record<string, string> {
  const lower = ownerRepoName.toLowerCase();
  const out = Object.fromEntries(Object.entries(repos).filter(([k]) => k.toLowerCase() !== lower));
  out[ownerRepoName] = dir;
  return out;
}

/** The mapped local path for owner/repo (case-insensitive), or null when no mapping exists. */
export function resolveRepoPath(ownerRepoName: string, config: Pick<Config, 'repos'>): string | null {
  return Object.entries(config.repos).find(([k]) => k.toLowerCase() === ownerRepoName.toLowerCase())?.[1] ?? null;
}

export interface Preflight {
  path: string;
  exists: boolean;
  isGitRepo: boolean;
  originUrl: string | null;
  originMatches: boolean;
  clean: boolean;
  currentBranch: string | null;
  branchExists: boolean;
  errors: string[];
}

export const DIRTY_TREE_ERROR = 'working tree has uncommitted changes — commit or stash them first';

export function preflight(
  dir: string,
  pr: PrRef,
  exec: ExecFn = defaultExec,
  matcher: OriginMatcher = originMatches,
): Preflight {
  const result: Preflight = {
    path: dir,
    exists: fs.existsSync(dir),
    isGitRepo: false,
    originUrl: null,
    originMatches: false,
    clean: false,
    currentBranch: null,
    branchExists: false,
    errors: [],
  };
  if (!result.exists) {
    result.errors.push('path does not exist');
    return result;
  }
  result.isGitRepo = isGitRepo(dir, exec);
  if (!result.isGitRepo) {
    result.errors.push('not a git repository');
    return result;
  }
  result.originUrl = originUrlOf(dir, exec);
  result.originMatches = !!result.originUrl && matcher(result.originUrl, ownerRepo(pr));
  if (!result.originMatches) result.errors.push(`origin ${result.originUrl ?? '(none)'} does not match ${ownerRepo(pr)}`);
  const status = exec('git', ['status', '--porcelain'], { cwd: dir });
  result.clean = status.code === 0 && status.stdout.trim() === '';
  if (!result.clean) result.errors.push(DIRTY_TREE_ERROR);
  const br = exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  result.currentBranch = br.code === 0 ? br.stdout.trim() : null;
  result.branchExists = exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${prBranchName(pr)}`], { cwd: dir }).code === 0;
  return result;
}

export function prBranchName(pr: PrRef): string {
  return `pr-${pr.number}`;
}

/** Always lands on the local branch `pr-N`, so "already on the PR branch" is a plain name check. */
export function checkoutPlan(pr: PrRef, branchExists: boolean): string[][] {
  const branch = prBranchName(pr);
  const fetch = ['git', 'fetch', 'origin', `pull/${pr.number}/head`];
  if (branchExists) return [fetch, ['git', 'checkout', branch], ['git', 'merge', '--ff-only', 'FETCH_HEAD']];
  return [fetch, ['git', 'checkout', '-b', branch, 'FETCH_HEAD']];
}

export interface StreamOpts {
  cwd: string;
  onLine: (line: string) => void;
}

export function runStreaming(cmd: string, args: string[], opts: StreamOpts): Promise<number> {
  return new Promise((resolve) => {
    opts.onLine(`$ ${[cmd, ...args].join(' ')}`);
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    const emit = (buf: Buffer) => buf.toString().split(/\r?\n/).filter(Boolean).forEach(opts.onLine);
    child.stdout.on('data', emit);
    child.stderr.on('data', emit);
    child.on('error', (e) => {
      opts.onLine(`error: ${e.message}`);
      resolve(127);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export interface CheckoutOptions {
  dir: string;
  pr: PrRef;
  onLine: (line: string) => void;
  exec?: ExecFn;
  matcher?: OriginMatcher;
  run?: (cmd: string, args: string[], opts: StreamOpts) => Promise<number>;
}

export interface CheckoutResult {
  ok: boolean;
  branch: string;
  preflight: Preflight;
  message: string;
}

export async function checkoutPr(o: CheckoutOptions): Promise<CheckoutResult> {
  const exec = o.exec ?? defaultExec;
  const run = o.run ?? runStreaming;
  const pf = preflight(o.dir, o.pr, exec, o.matcher);
  const branch = prBranchName(o.pr);
  if (pf.errors.length) return { ok: false, branch, preflight: pf, message: `refused: ${pf.errors.join('; ')}` };
  if (pf.branchExists) o.onLine(`note: local branch ${branch} already exists — fast-forwarding it to the PR head`);
  for (const [cmd, ...args] of checkoutPlan(o.pr, pf.branchExists)) {
    const code = await run(cmd, args, { cwd: o.dir, onLine: o.onLine });
    if (code !== 0) return { ok: false, branch, preflight: pf, message: `${cmd} ${args[0]} failed with exit code ${code}` };
  }
  const now = exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: o.dir });
  const current = now.code === 0 ? now.stdout.trim() : null;
  if (current !== branch) {
    return { ok: false, branch, preflight: pf, message: `expected to be on ${branch} after checkout but HEAD is ${current ?? 'unknown'}` };
  }
  return { ok: true, branch, preflight: pf, message: `checked out ${branch} (PR #${o.pr.number}) in ${o.dir}` };
}

export function cloneUrl(pr: PrRef): string {
  return `https://github.com/${pr.owner}/${pr.repo}.git`;
}
