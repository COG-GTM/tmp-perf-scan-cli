#!/usr/bin/env node
import React from 'react';
import { render, type Instance } from 'ink';
import open from 'open';
import { App } from './app.js';
import { mockMessages, terminal } from './actions.js';
import { DevinApi, sortByCreated } from './api/devin.js';
import { defaultConfigPath, effectiveApiKey, effectiveOrgId, ENV_API_KEY, ENV_ORG_ID, loadConfig, resolvePackageRoot } from './config.js';
import { commandOnPath } from './git.js';
import { onboardingSteps, setupNeeded, setupReason } from './onboarding.js';
import { loadPlaybooks } from './playbooks.js';
import { primaryPr, remediationOf } from './remediation.js';
import { formatRow, headerRow, visibleSessions } from './screens/SessionList.js';
import { initStore, type AppState } from './store.js';
import type { Message, PullRequest, Session } from './types.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface Args {
  command: 'tui' | 'list' | 'setup' | 'pr' | 'open' | 'help';
  /** `pr` / `open`: session id (or unique prefix); omitted = newest PR-backed session */
  session?: string;
  tag?: string;
  all: boolean;
  mock: boolean;
  json: boolean;
  /** `pr` / `open`: print the URL instead of launching the browser */
  print: boolean;
  config?: string;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { command: 'tui', all: false, mock: false, json: false, print: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${a}`);
      return v;
    };
    if (a === 'list' || a === 'setup' || a === 'pr' || a === 'open') args.command = a;
    else if ((args.command === 'pr' || args.command === 'open') && !a.startsWith('-') && !args.session) args.session = a;
    else if (a === 'help' || a === '--help' || a === '-h') args.command = 'help';
    else if (a === '--print' || a === '-p') args.print = true;
    else if (a === '--tag' || a === '-t') args.tag = next();
    else if (a.startsWith('--tag=')) args.tag = a.slice(6);
    else if (a === '--all' || a === '-a') args.all = true;
    else if (a === '--mock') args.mock = true;
    else if (a === '--json') args.json = true;
    else if (a === '--config') args.config = next();
    else if (a.startsWith('--config=')) args.config = a.slice(9);
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

const HELP = `cou-ads-perf — browse tagged Devin sessions, deploy a fix locally with the configured playbook, or send adjustments back to the cloud

usage:
  cou-ads-perf [--tag <name>] [--all] [--mock] [--config <path>]   interactive TUI (default)
  cou-ads-perf list [--tag <name>] [--all] [--json] [--mock]        print sessions and exit
  cou-ads-perf setup                                                (re)enter and validate the org id + API key
  cou-ads-perf pr [<session>] [--print] [--tag <name>] [--mock]     open a fix's PR on GitHub (default: newest PR-backed session)
  cou-ads-perf open [<session>] [--print] [--tag <name>] [--mock]   open a fix's Devin cloud session in the browser

  <session> is a session id or a unique prefix of one, e.g. "edcaf5e6".

flags:
  --print, -p        pr/open: print the URL instead of opening a browser
  --tag, -t <name>   tag to query (default: from config, initially "ads-performance-fix")
  --all, -a          include sessions without a PR (default: with PR only)
  --json             list: emit full session JSON
  --mock             use fixtures/sessions.json + fixtures/automations.json instead of the API
  --config <path>    config file (default: <package>/.cou-ads-perf/config.json)

env:
  ${ENV_API_KEY}   overrides the stored API key (an org-scoped key: View/Manage sessions + View automations)
  ${ENV_ORG_ID}    overrides the stored organization id (org_…)
`;

function loadMock(): Session[] {
  return JSON.parse(fs.readFileSync(path.join(resolvePackageRoot(), 'fixtures', 'sessions.json'), 'utf8'));
}

/** Loads a session's transcript, or null when transcript lookups are disabled in config. */
type MessageLoader = ((sessionId: string) => Promise<Message[]>) | null;

async function fetchTagged(args: Args): Promise<{ tag: string; sessions: Session[]; loadMessages: MessageLoader } | null> {
  const { config, warnings } = loadConfig(args.config ?? defaultConfigPath());
  for (const w of warnings) console.error(`warning: ${w}`);
  const tag = args.tag ?? config.tag;
  if (args.mock) {
    return { tag, sessions: loadMock().filter((s) => s.tags?.includes(tag)), loadMessages: async (id) => mockMessages(id) };
  }
  const key = effectiveApiKey(config);
  const orgId = effectiveOrgId(config);
  if (!key || !orgId) {
    console.error(`no ${key ? 'organization id' : 'API key'} configured. Run \`cou-ads-perf setup\` or set ${key ? ENV_ORG_ID : ENV_API_KEY}.`);
    return null;
  }
  const api = new DevinApi(key, orgId);
  return { tag, sessions: await api.listSessionsByTag(tag), loadMessages: config.messagesEnabled ? (id) => api.listMessages(id) : null };
}

/** Resolve a session by id or unique prefix (leading `devin-` optional on either side). */
export function findSession(sessions: Session[], wanted: string): { session: Session } | { error: string } {
  const q = wanted.trim().toLowerCase().replace(/^devin-/, '');
  const hits = sessions.filter((s) => s.session_id.toLowerCase().replace(/^devin-/, '').startsWith(q));
  if (hits.length === 1) return { session: hits[0] };
  if (hits.length === 0) return { error: `no tagged session matches "${wanted}"` };
  return { error: `"${wanted}" is ambiguous: ${hits.map((s) => s.session_id).join(', ')}` };
}

/**
 * The PR for a session. Uses the API / structured_output fast path first and only
 * fetches the transcript when that finds nothing, so records published solely in
 * a message (e.g. before the API attached the PR) still resolve.
 */
async function resolvePr(session: Session, loadMessages: MessageLoader): Promise<PullRequest | null> {
  const fast = primaryPr(session, remediationOf(session).record);
  if (fast || !loadMessages) return fast;
  try {
    return primaryPr(session, remediationOf(session, await loadMessages(session.session_id)).record);
  } catch (e) {
    console.error(`warning: could not load transcript for ${session.session_id}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * Pick the session `pr`/`open` act on: an id/prefix match, or — with no id — the
 * newest PR-backed one. Newest-first, each candidate is checked via `resolvePr`,
 * so a newer transcript-only PR wins over an older API-attached one.
 */
export async function pickSession(
  sessions: Session[],
  wanted: string | undefined,
  loadMessages: MessageLoader,
): Promise<{ session: Session; pr: PullRequest | null } | { error: string }> {
  if (wanted) {
    const found = findSession(sessions, wanted);
    if ('error' in found) return found;
    return { session: found.session, pr: await resolvePr(found.session, loadMessages) };
  }
  for (const session of sortByCreated(sessions).reverse()) {
    const pr = await resolvePr(session, loadMessages);
    if (pr) return { session, pr };
  }
  return { error: 'no session with a PR found; pass a session id' };
}

async function runOpen(args: Args): Promise<number> {
  const data = await fetchTagged(args);
  if (!data) return 1;
  const picked = await pickSession(data.sessions, args.session, data.loadMessages);
  if ('error' in picked) {
    console.error(`${picked.error} (tag "${data.tag}")`);
    return 1;
  }
  const { session, pr } = picked;
  let url = session.url;
  if (args.command === 'pr') {
    if (!pr) {
      console.error(`${session.session_id} has no PR yet — open the session instead: cou-ads-perf open ${session.session_id}`);
      return 1;
    }
    url = pr.pr_url;
  }
  console.log(url);
  if (!args.print) await open(url);
  return 0;
}

async function runList(args: Args): Promise<number> {
  const data = await fetchTagged(args);
  if (!data) return 1;
  const { tag, sessions } = data;
  const rows = visibleSessions(sortByCreated(sessions), args.all);
  if (args.json) {
    console.log(JSON.stringify(rows, null, 2));
    return 0;
  }
  const width = process.stdout.columns || 120;
  console.log(headerRow(width));
  for (const s of rows) console.log(formatRow(s, width));
  console.error(`${rows.length} session(s) ${args.all ? '' : 'with a PR '}tagged "${tag}"${args.all ? '' : ` (${sessions.length} total; use --all to include sessions without a PR)`}`);
  return 0;
}

function runTui(args: Args): Promise<void> {
  const configPath = args.config ?? defaultConfigPath();
  const { config, warnings } = loadConfig(configPath);
  const steps = onboardingSteps(config);
  const hasKey = args.mock || !setupNeeded(config);
  const initial: AppState = {
    config,
    configPath,
    tag: args.tag ?? config.tag,
    showAll: args.all,
    mock: args.mock,
    sessions: [],
    automations: [],
    loading: false,
    error: null,
    cursor: 0,
    screens: [hasKey && args.command !== 'setup' ? { name: 'list' } : { name: 'setup', reason: hasKey ? undefined : setupReason(steps) }],
    playbooks: loadPlaybooks(),
    messages: {},
    devinOnPath: commandOnPath('devin'),
    status: null,
    warnings,
  };
  initStore(initial);

  let done: () => void = () => {};
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });
  // Each mount gets its own token so a suspend-unmount (for launching devin / $EDITOR)
  // is never mistaken for the user quitting, even though waitUntilExit settles asynchronously.
  let current: { inst: Instance; suspended: boolean } | null = null;
  function mount(): void {
    const token = { inst: render(<App />, { exitOnCtrlC: true, alternateScreen: true, patchConsole: false }), suspended: false };
    current = token;
    void token.inst.waitUntilExit().then(() => {
      if (!token.suspended) done();
    });
  }
  mount();
  terminal.suspend = () => {
    if (!current) return;
    current.suspended = true;
    current.inst.unmount();
  };
  terminal.resume = () => mount();
  return finished.then(() => process.exit(0));
}

async function main() {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    console.error(HELP);
    process.exit(2);
  }
  if (args.command === 'help') {
    console.log(HELP);
    return;
  }
  if (args.command === 'list') process.exit(await runList(args));
  if (args.command === 'pr' || args.command === 'open') process.exit(await runOpen(args));
  await runTui(args);
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
