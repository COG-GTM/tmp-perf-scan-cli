import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import open from 'open';
import { findingUrl, loadAutomations, loadMessages } from '../actions.js';
import { shortId, wrapText } from '../format.js';
import { parsePrUrl } from '../git.js';
import { fmtSeverity, primaryPr, remediationOf, type Remediation } from '../remediation.js';
import { pop, push, setStatus, useStore } from '../store.js';
import type { PullRequest } from '../types.js';
import { Button, type ButtonColor, Header, KeyHints, Loading, ScrollBox, StatusLine, useKeys, useScroll, useTerminalSize, Working } from '../components/ui.js';
import { rowStatus } from './SessionList.js';

type ActionId = 'launch' | 'adjust' | 'finding' | 'open' | 'pr' | 'checkout' | 'complete' | 'delete';
type Action = { id: ActionId; hotkey: string; label: string; color: ButtonColor; disabled?: boolean };

/**
 * The five buttons, in display order. Open finding and View PR are shown
 * disabled rather than hidden so the layout is stable.
 */
export function sessionActions(pr: PullRequest | null, finding: string | null): Action[] {
  return [
    { id: 'launch', hotkey: 'd', label: 'Deploy this fix', color: 'green' },
    { id: 'adjust', hotkey: 'm', label: 'Make adjustments', color: 'blue' },
    { id: 'finding', hotkey: 'f', label: 'Open finding', color: 'yellow', disabled: !finding },
    { id: 'open', hotkey: 'o', label: 'View session', color: 'cyan' },
    { id: 'pr', hotkey: 'v', label: 'View PR', color: 'magenta', disabled: !pr },
  ];
}

/** Shortcut-only actions (no button): key → what it does, shown in the key hints. */
export const SESSION_SHORTCUTS: ReadonlyArray<{ id: ActionId; hotkey: string; label: string }> = [
  { id: 'checkout', hotkey: 'c', label: 'checkout PR' },
  { id: 'complete', hotkey: 'C', label: 'mark complete' },
  { id: 'delete', hotkey: 'D', label: 'delete' },
];

/** Compact, scrollable rendering of the remediation record; nothing beyond what the record says. */
export function findingLines(rem: Remediation, pr: PullRequest | null, width: number): string[] {
  const f = rem.finding;
  const headText = [rem.severity && fmtSeverity(rem.severity), rem.finding_id, rem.scan_id, rem.source && `via ${rem.source}`].filter(Boolean).join(' · ');
  const head = wrapText(headText, width);
  if (!f) {
    return [...(headText ? head : ['no finding metadata on this session']), '', ...wrapText('No remediation record: structured_output is empty and the transcript has no ADS-PERF-RECORD block.', width)];
  }
  const prText = pr ? `PR #${parsePrUrl(pr.pr_url)?.number ?? '?'} ${pr.pr_state} ${pr.pr_url}` : 'no PR';
  const status = rem.record ? rem.record.status + (rem.record.blocked_reason ? ` — ${rem.record.blocked_reason}` : '') : 'in progress (no record yet)';
  const section = (label: string, text: string) => ['', label, ...wrapText(text || '—', width - 2).map((l) => `  ${l}`)];
  const field = (label: string, text: string) => wrapText(text, width - 8).map((l, i) => `${i === 0 ? label.padEnd(8) : ' '.repeat(8)}${l}`);
  return [
    ...head,
    ...wrapText(f.title, width),
    ...field('status', status),
    ...field('pr', prText),
    ...field('files', f.files.join(', ') || '—'),
    ...section('Issue', f.issue),
    ...section('Suggested improvement', f.suggested_improvement),
    ...section('Additional context', f.additional_context),
  ];
}

/** One session: title + status, the action buttons, and the Finding record. */
export function SessionDetail({ sessionId }: { sessionId: string }) {
  const s = useStore();
  const { columns, rows } = useTerminalSize();
  const session = s.sessions.find((x) => x.session_id === sessionId);
  const [focus, setFocus] = useState(0);
  const [msgState, setMsgState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [msgError, setMsgError] = useState('');
  const width = Math.max(60, columns - 4);
  const bodyHeight = Math.max(5, rows - 11 - s.warnings.length);

  const messages = s.messages[sessionId];
  const rem = useMemo(() => (session ? remediationOf(session, messages) : null), [session, messages]);
  const pr = session && rem ? primaryPr(session, rem.record) : null;
  const finding = findingUrl(s.automations, rem?.finding_id);
  const actions = sessionActions(pr, finding);
  const status = session ? rowStatus(session, messages) : { label: '', color: 'gray' as const };
  const findLines = useMemo(() => (rem ? findingLines(rem, pr, width) : []), [rem, pr, width]);
  const scroll = useScroll(findLines.length, bodyHeight);

  // Older sessions publish the record only in the transcript; fetch it once when structured_output has none.
  const needsTranscript = !!rem && !rem.record;

  // Open finding targets the scan automation's latest run; refresh it so a run that
  // started since the list last polled (or a transient fetch failure) isn't kept.
  useEffect(() => {
    void loadAutomations();
  }, []);

  useEffect(() => {
    if (!needsTranscript || msgState !== 'idle' || !s.config.messagesEnabled) return;
    setMsgState('loading');
    loadMessages(sessionId)
      .then(() => setMsgState('done'))
      .catch((e) => {
        setMsgError((e as Error).message);
        setMsgState('error');
      });
  }, [needsTranscript]);

  const run = (id: ActionId) => {
    if (!session) return;
    if (id === 'launch') return push({ name: 'launch', sessionId });
    if (id === 'adjust') return push({ name: 'adjust', sessionId });
    if (id === 'finding') {
      if (!finding) return setStatus(rem?.finding_id ? 'no scan run to show the finding in — check the scan automation id in Settings' : 'no finding id on this session');
      void open(finding);
      return setStatus(`opened ${finding}`);
    }
    if (id === 'open') {
      void open(session.url);
      return setStatus(`opened ${session.url}`);
    }
    if (id === 'pr') {
      if (!pr) return setStatus('no PR on this session');
      void open(pr.pr_url);
      return setStatus(`opened ${pr.pr_url}`);
    }
    if (id === 'complete' || id === 'delete') return push({ name: 'resolve', sessionId, resolution: id });
    if (!pr || !parsePrUrl(pr.pr_url)) return setStatus('no PR on this session — nothing to check out');
    return push({ name: 'checkout', sessionId });
  };

  useKeys((input, key) => {
    if (key.escape) return pop();
    if (key.rightArrow) return setFocus((f) => (f + 1) % actions.length);
    if (key.leftArrow) return setFocus((f) => (f + actions.length - 1) % actions.length);
    if (key.return) return run(actions[focus].id);
    if (key.upArrow || input === 'k') return scroll.up();
    if (key.downArrow || input === 'j') return scroll.down();
    if (key.pageUp) return scroll.up(bodyHeight);
    if (key.pageDown) return scroll.down(bodyHeight);
    if (input === 'g') return scroll.top();
    if (input === 'G') return scroll.bottom();
    const hit = actions.find((a) => a.hotkey === input) ?? SESSION_SHORTCUTS.find((a) => a.hotkey === input);
    if (hit) return run(hit.id);
  });

  if (!session) {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Header />
        <Text color="red">session {sessionId} not found in the loaded list</Text>
        <KeyHints hints={[['Esc', 'back']]} />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle={`session ${shortId(session.session_id)}`} />
      <Box marginTop={1} flexDirection="column">
        <Text bold wrap="truncate">{session.title}</Text>
        <Box>
          {status.working ? <Text><Working /> </Text> : null}
          <Text color={status.color} bold>{status.label}</Text>
          {status.working && session.status_detail ? <Text dimColor> · {session.status_detail}</Text> : null}
          {rem?.severity ? <Text dimColor> · {fmtSeverity(rem.severity)}</Text> : null}
          {pr ? <Text dimColor> · PR #{parsePrUrl(pr.pr_url)?.number ?? '?'}</Text> : null}
        </Box>
        <Box marginTop={1} flexWrap="wrap">
          {actions.map((a, i) => (
            <Button key={a.id} hotkey={a.hotkey} label={a.label} color={a.color} focused={i === focus} disabled={a.disabled} />
          ))}
        </Box>
      </Box>
      <Box marginTop={1} flexDirection="column" height={bodyHeight}>
        {rem && !rem.record && msgState === 'loading' ? (
          <Loading label="looking for the remediation record in the transcript…" />
        ) : rem && !rem.record && msgState === 'error' ? (
          <Text color="red">could not check the transcript for a record: {msgError}</Text>
        ) : (
          <ScrollBox lines={findLines} offset={scroll.offset} height={bodyHeight} />
        )}
      </Box>
      <Box marginTop={1} flexDirection="column">
        <StatusLine />
        <KeyHints hints={[['←→', 'pick action'], ['Enter', 'run it'], ...SESSION_SHORTCUTS.map((a) => [a.hotkey, a.label] as [string, string]), ['↑↓', 'scroll'], ['Esc', 'back']]} />
      </Box>
    </Box>
  );
}
