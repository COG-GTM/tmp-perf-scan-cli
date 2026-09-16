import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { TextField as TextInput } from '../components/TextField.js';
import { loadMessages, terminal } from '../actions.js';
import { shortId } from '../format.js';
import { checkoutPr, DIRTY_TREE_ERROR, ownerRepo, parsePrUrl, preflight, prBranchName, resolveRepoPath, type Preflight, type PrRef } from '../git.js';
import { buildLaunchSpec, runInteractive } from '../launch.js';
import { primaryPr, remediationOf } from '../remediation.js';
import { pop, setStatus, useStore } from '../store.js';
import type { Message } from '../types.js';
import { renderTemplate } from '../template.js';
import { Button, Header, KeyHints, Loading, ScrollBox, StatusLine, useKeys, useTerminalSize } from '../components/ui.js';

type Mode =
  | { kind: 'idle' }
  | { kind: 'guidance' }
  | { kind: 'rendering' }
  | { kind: 'checkout'; lines: string[] }
  | { kind: 'failed'; lines: string[] };

const ACTIONS = [{ id: 'deploy', hotkey: 'd', label: 'Deploy', color: 'green' }] as const;
type ActionId = (typeof ACTIONS)[number]['id'];

/** The local prompt: the rendered playbook, plus whatever the user typed for "Deploy with guidance". */
export function withGuidance(prompt: string, guidance: string): string {
  const g = guidance.trim();
  return g ? `${prompt}\n\nAdditional guidance from the operator:\n${g}` : prompt;
}

export type DeployStep = { kind: 'ready' } | { kind: 'checkout' } | { kind: 'refuse'; reason: string };

/**
 * What Deploy must do with the resolved checkout before starting `devin`.
 * A missing path, non-git dir or foreign origin is always refused — a stale
 * repo mapping must never start the agent somewhere else. A checkout already
 * on the PR branch is used as-is, local edits included (presumably from the
 * last run); anything else goes through `checkoutPr`, which insists on a clean
 * tree (refused here too, so the user sees why before any command runs).
 */
export function deployStep(pf: Preflight, pr: PrRef): DeployStep {
  if (!pf.exists || !pf.isGitRepo || !pf.originMatches) {
    return { kind: 'refuse', reason: `${pf.path}: ${pf.errors.filter((e) => e !== DIRTY_TREE_ERROR).join('; ')}` };
  }
  if (pf.currentBranch === prBranchName(pr)) return { kind: 'ready' };
  if (!pf.clean) return { kind: 'refuse', reason: `on ${pf.currentBranch ?? 'an unknown branch'} with uncommitted changes — commit or stash them before switching to ${prBranchName(pr)}` };
  return { kind: 'checkout' };
}

/**
 * Deploy → local: check out the fix's PR branch, then suspend the TUI into an
 * interactive `devin` REPL in that checkout, opened on the single configured
 * playbook rendered for this session. Quitting `devin` brings the TUI back.
 * `g` is the shortcut-only "Deploy with guidance": same playbook plus an optional
 * note. Only this playbook ever runs here; free-form follow-ups live on the
 * Adjust screen. `action` runs Deploy straight away (the list's `d` lands here).
 */
export function Deploy({ sessionId, action }: { sessionId: string; action?: ActionId }) {
  const s = useStore();
  const { columns, rows } = useTerminalSize();
  const session = s.sessions.find((x) => x.session_id === sessionId);
  const [guidance, setGuidance] = useState('');
  const [mode, setMode] = useState<Mode>({ kind: 'idle' });
  const playbook = s.playbooks.deploy;
  const width = Math.max(60, columns - 4);

  /**
   * Repo + cwd for the run; legacy sessions may only reveal their repo once the
   * transcript is loaded. A run needs the fix's own checkout — there is no
   * fallback directory, since the agent edits whatever it is started in.
   */
  function resolveTarget(messages: Message[] | undefined) {
    const rem = session ? remediationOf(session, messages) : null;
    const pr = parsePrUrl(session && rem ? primaryPr(session, rem.record)?.pr_url : undefined);
    const repoName = pr ? ownerRepo(pr) : rem?.repo ?? null;
    const repoPath = repoName ? resolveRepoPath(repoName, s.config) : null;
    return { rem, pr, repoName, repoPath };
  }
  const { pr, repoName, repoPath } = resolveTarget(s.messages[sessionId]);

  async function deploy(extra = '') {
    try {
      await doDeploy(extra);
    } catch (e) {
      setMode({ kind: 'idle' });
      setStatus(`deploy failed: ${(e as Error).message}`);
    }
  }

  async function doDeploy(extra: string) {
    if (!session) return;
    if (!s.mock && !s.devinOnPath) return setStatus('devin CLI not found on PATH — install it, then try again');
    setMode({ kind: 'rendering' });
    let messages = s.messages[sessionId];
    const initial = resolveTarget(messages);
    if (!messages && initial.rem && !initial.rem.record && !initial.repoPath && s.config.messagesEnabled) {
      try {
        messages = await loadMessages(session.session_id);
      } catch {
        /* renderTemplate reports fetch failures inside the prompt */
      }
    }
    const target = resolveTarget(messages);
    if (!target.repoPath) {
      setMode({ kind: 'idle' });
      return setStatus(
        target.repoName
          ? `no local checkout of ${target.repoName} — check the PR out first, or map the repo in Settings`
          : 'this session names no repo or PR to deploy into',
      );
    }
    const rendered = await renderTemplate(playbook.prompt, session, {
      tag: s.tag,
      repoPath: target.repoPath,
      messages,
      fetchMessages: s.config.messagesEnabled ? () => loadMessages(session.session_id) : undefined,
    });
    const prompt = withGuidance(rendered.text, extra);
    const unresolved = rendered.missing.length ? ` · unresolved ${rendered.missing.map((m) => `{{${m}}}`).join(' ')}` : '';
    const branch = target.pr ? prBranchName(target.pr) : 'the current branch';
    if (s.mock) {
      setMode({ kind: 'idle' });
      pop();
      return setStatus(`mock: would open devin in ${target.repoPath} on ${branch} with "${playbook.name}"${unresolved}`);
    }

    const step = target.pr ? deployStep(preflight(target.repoPath, target.pr), target.pr) : { kind: 'ready' as const };
    if (step.kind === 'refuse') {
      setMode({ kind: 'idle' });
      return setStatus(`refused: ${step.reason}`);
    }
    if (step.kind === 'checkout' && target.pr) {
      const lines: string[] = [];
      setMode({ kind: 'checkout', lines });
      const result = await checkoutPr({
        dir: target.repoPath,
        pr: target.pr,
        onLine: (l) => {
          lines.push(l);
          setMode({ kind: 'checkout', lines: [...lines] });
        },
      });
      if (!result.ok) {
        setStatus(`checkout failed: ${result.message}`);
        return setMode({ kind: 'failed', lines: [...lines, `✗ ${result.message}`] });
      }
    }

    setMode({ kind: 'idle' });
    pop();
    let code: number;
    try {
      code = runInteractive(buildLaunchSpec(prompt, target.repoPath, s.config), terminal);
    } catch (e) {
      return setStatus(`devin was not started: ${(e as Error).message}`);
    }
    setStatus(code === 0 ? `devin exited — back from "${playbook.name}" on ${branch} in ${target.repoPath}${unresolved}` : `devin exited with code ${code}`);
  }

  function run(id: ActionId) {
    if (id === 'deploy') void deploy();
  }

  useEffect(() => {
    if (action) run(action);
  }, []);

  useKeys((ch, key) => {
    if (mode.kind === 'guidance') {
      if (key.escape) return setMode({ kind: 'idle' });
      return;
    }
    if (mode.kind === 'failed') {
      if (key.return || key.escape) return setMode({ kind: 'idle' });
      return;
    }
    if (mode.kind !== 'idle') return;
    if (key.escape) return pop();
    if (key.return) return run('deploy');
    if (ch === 'g') {
      setStatus(null);
      return setMode({ kind: 'guidance' });
    }
    const hit = ACTIONS.find((a) => a.hotkey === ch);
    if (hit) return run(hit.id);
  });

  if (!session) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Header />
        <Text color="red">session not found</Text>
        <KeyHints hints={[['Esc', 'back']]} />
      </Box>
    );
  }

  const busy = mode.kind === 'rendering' || mode.kind === 'checkout';
  const outHeight = Math.max(4, rows - 16);
  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle={`deploy · ${shortId(sessionId)}`} />
      <Box marginTop={1} flexDirection="column">
        <Text bold wrap="truncate">{session.title}</Text>
      </Box>

      <Box marginTop={1} flexWrap="wrap">
        {ACTIONS.map((a) => (
          <Button key={a.id} hotkey={a.hotkey} label={a.label} color={a.color} focused={mode.kind === 'idle'} />
        ))}
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text wrap="truncate">
          <Text dimColor>playbook  </Text>
          <Text color="magenta">{playbook.name}</Text>
        </Text>
        <Text wrap="truncate">
          <Text dimColor>branch    </Text>
          {pr ? <Text>{prBranchName(pr)}</Text> : <Text color="yellow">no PR — runs on the current branch</Text>}
        </Text>
        <Text wrap="truncate">
          <Text dimColor>cwd       </Text>
          {repoPath ? <Text>{repoPath}</Text> : <Text color="yellow">{repoName ? `${repoName} not checked out locally` : 'unknown repo'}</Text>}
        </Text>
        <Text dimColor wrap="truncate">opens an interactive devin session there with the playbook as its first prompt; quit devin to come back here</Text>
      </Box>

      {mode.kind === 'rendering' ? (
        <Box marginTop={1}><Loading label="rendering the playbook for this session…" /></Box>
      ) : mode.kind === 'checkout' ? (
        <Box marginTop={1} flexDirection="column">
          <Loading label={`checking out ${pr ? prBranchName(pr) : 'the PR branch'}…`} />
          <ScrollBox lines={mode.lines} offset={Math.max(0, mode.lines.length - outHeight)} height={outHeight} />
        </Box>
      ) : mode.kind === 'failed' ? (
        <Box marginTop={1} flexDirection="column">
          <ScrollBox lines={mode.lines} offset={Math.max(0, mode.lines.length - outHeight)} height={outHeight} />
          <Text color="red">Checkout failed — devin was not started. Enter to go back.</Text>
        </Box>
      ) : mode.kind === 'guidance' ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="green">▶ Deploy with guidance</Text>
          <Text dimColor wrap="truncate">optional note appended to the playbook before devin starts</Text>
          <Box borderStyle="round" borderColor="green" paddingX={1} width={width}>
            <Text color="green">› </Text>
            <TextInput value={guidance} onChange={setGuidance} focus onSubmit={(v) => void deploy(v)} placeholder="e.g. focus on the selector in TokenList.tsx · Enter deploys · Esc cancels" />
          </Box>
        </Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        <StatusLine />
        {mode.kind === 'guidance' ? (
          <KeyHints hints={[['Enter', 'deploy with this guidance'], ['Esc', 'cancel']]} />
        ) : mode.kind === 'failed' ? (
          <KeyHints hints={[['Enter', 'back']]} />
        ) : (
          <KeyHints hints={[['Enter', 'deploy'], ['Esc', 'back']]} extra={busy ? undefined : 'g  deploy with guidance'} />
        )}
      </Box>
    </Box>
  );
}
