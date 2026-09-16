import React, { useEffect, useState } from 'react';
import fs from 'node:fs';
import { Box, Text } from 'ink';
import { TextField as TextInput } from '../components/TextField.js';
import { updateConfig } from '../actions.js';
import { shortId } from '../format.js';
import { absoluteRepoPath, checkoutPlan, checkoutPr, cloneUrl, ownerRepo, parsePrUrl, preflight, prBranchName, resolveRepoPath, runStreaming, withRepoMapping, type Preflight, type PrRef } from '../git.js';
import { primaryPr, remediationOf } from '../remediation.js';
import { pop, setStatus, useStore } from '../store.js';
import { Header, KeyHints, Loading, ScrollBox, StatusLine, useKeys, useTerminalSize } from '../components/ui.js';

type Phase = 'path' | 'missing' | 'preflight' | 'running' | 'done';

export function Checkout({ sessionId }: { sessionId: string }) {
  const s = useStore();
  const { rows } = useTerminalSize();
  const session = s.sessions.find((x) => x.session_id === sessionId);
  const pr: PrRef | null = parsePrUrl(session ? primaryPr(session, remediationOf(session, s.messages[sessionId]).record)?.pr_url : undefined);
  const repoName = pr ? ownerRepo(pr) : '';

  const resolved = pr ? resolveRepoPath(repoName, s.config) : null;
  const [dir, setDir] = useState(resolved ?? '');
  const [phase, setPhase] = useState<Phase>(resolved ? 'preflight' : 'path');
  const [pf, setPf] = useState<Preflight | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [ok, setOk] = useState<boolean | null>(null);
  const [mapped, setMapped] = useState(!!resolved && !!s.config.repos[repoName]);

  const addLine = (l: string) => setLines((prev) => [...prev, l]);

  useEffect(() => {
    if (phase === 'preflight' && pr) setPf(preflight(dir, pr));
  }, [phase, dir]);

  function submitPath(v: string) {
    if (!v.trim()) return;
    const p = absoluteRepoPath(v);
    setDir(p);
    setPhase(fs.existsSync(p) ? 'preflight' : 'missing');
  }

  async function clone() {
    if (!pr) return;
    setPhase('running');
    setLines([]);
    const code = await runStreaming('git', ['clone', cloneUrl(pr), dir], { cwd: process.cwd(), onLine: addLine });
    if (code === 0) {
      addLine('clone complete');
      setPhase('preflight');
    } else {
      setOk(false);
      setPhase('done');
    }
  }

  async function run() {
    if (!pr || !pf || pf.errors.length) return;
    setPhase('running');
    setLines([]);
    const result = await checkoutPr({ dir, pr, onLine: addLine });
    setOk(result.ok);
    addLine(result.ok ? `✓ ${result.message}` : `✗ ${result.message}`);
    setPhase('done');
  }

  function persistMapping() {
    if (!pr) return;
    updateConfig({ repos: withRepoMapping(s.config.repos, repoName, dir) });
    setMapped(true);
    setStatus(`saved ${repoName} → ${dir}`);
  }

  useKeys((input, key) => {
    if (key.escape) return phase === 'running' ? undefined : pop();
    if (phase === 'missing') {
      if (input === 'c') return void clone();
      if (input === 'e') return setPhase('path');
    }
    if (phase === 'preflight') {
      if ((input === 'y' || key.return) && pf && pf.errors.length === 0) return void run();
      if (input === 'e') return setPhase('path');
      if (input === 'm') return persistMapping();
      if (input === 'r' && pr) return setPf(preflight(dir, pr));
    }
    if (phase === 'done') {
      if (input === 'm' && ok) return persistMapping();
      if (key.return) return pop();
    }
  });

  if (!session || !pr) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Header />
        <Text color="red">this session has no GitHub PR to check out</Text>
        <KeyHints hints={[['Esc', 'back']]} />
      </Box>
    );
  }

  const plan = checkoutPlan(pr, pf?.branchExists ?? false).map((c) => c.join(' '));
  const outHeight = Math.max(4, rows - 16);

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle={`checkout · ${shortId(sessionId)}`} />
      <Box marginTop={1} flexDirection="column">
        <Text bold>Check out PR #{pr.number} of {repoName} locally</Text>
        <Text dimColor>{pr.url}</Text>
        <Text>local path: <Text color="cyan">{dir || '(none)'}</Text>{mapped ? <Text dimColor> (saved mapping)</Text> : null}</Text>
      </Box>

      {phase === 'path' ? (
        <Box marginTop={1} flexDirection="column">
          <Text>Where is {repoName} checked out? (no repo mapping saved yet — press m after preflight to remember the path)</Text>
          <Box>
            <Text color="cyan">path › </Text>
            <TextInput value={dir} onChange={setDir} onSubmit={submitPath} />
          </Box>
        </Box>
      ) : null}

      {phase === 'missing' ? (
        <Box marginTop={1} flexDirection="column">
          <Text color="yellow">{dir} does not exist.</Text>
          <Text>Press <Text color="cyan" bold>c</Text> to clone {cloneUrl(pr)} there, or <Text color="cyan" bold>e</Text> to edit the path.</Text>
        </Box>
      ) : null}

      {phase === 'preflight' && pf ? (
        <Box marginTop={1} flexDirection="column">
          <Check ok={pf.isGitRepo} label="git repository" />
          <Check ok={pf.originMatches} label={`origin matches ${repoName}`} detail={pf.originUrl ?? '(no origin)'} />
          <Check ok={pf.clean} label="working tree clean" detail={pf.clean ? '' : 'commit or stash your changes first'} />
          <Text>current branch: <Text color="cyan">{pf.currentBranch ?? '?'}</Text>{pf.branchExists ? <Text color="yellow">  · {prBranchName(pr)} already exists — will be fast-forwarded to the PR head</Text> : null}</Text>
          <Box marginTop={1} flexDirection="column">
            <Text dimColor>will run in {dir}:</Text>
            {plan.map((c, i) => <Text key={i}>  $ {c}</Text>)}
          </Box>
          <Box marginTop={1}>
            {pf.errors.length === 0 ? <Text color="green">Ready. Press y to check out.</Text> : <Text color="red">Refusing: {pf.errors.join('; ')}</Text>}
          </Box>
        </Box>
      ) : null}

      {phase === 'running' ? (
        <Box marginTop={1} flexDirection="column">
          <Loading label="running…" />
          <ScrollBox lines={lines} offset={Math.max(0, lines.length - outHeight)} height={outHeight} />
        </Box>
      ) : null}

      {phase === 'done' ? (
        <Box marginTop={1} flexDirection="column">
          <ScrollBox lines={lines} offset={Math.max(0, lines.length - outHeight)} height={outHeight} />
          <Text color={ok ? 'green' : 'red'}>{ok ? 'Done.' : 'Failed.'} Enter/Esc to go back.{ok && !mapped ? ' Press m to remember this path for the repo.' : ''}</Text>
        </Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        <StatusLine />
        <KeyHints
          hints={
            phase === 'preflight'
              ? [['y', 'check out'], ['e', 'edit path'], ['m', 'remember path'], ['r', 're-run preflight'], ['Esc', 'back']]
              : phase === 'missing'
                ? [['c', 'clone'], ['e', 'edit path'], ['Esc', 'back']]
                : phase === 'done'
                  ? [['Enter', 'back'], ...(ok && !mapped ? ([['m', 'remember path']] as [string, string][]) : [])]
                  : [['Enter', 'continue'], ['Esc', 'back']]
          }
        />
      </Box>
    </Box>
  );
}

function Check({ ok, label, detail }: { ok: boolean; label: string; detail?: string }) {
  return (
    <Text>
      <Text color={ok ? 'green' : 'red'}>{ok ? '✓' : '✗'}</Text> {label}{detail ? <Text dimColor>  {detail}</Text> : null}
    </Text>
  );
}
