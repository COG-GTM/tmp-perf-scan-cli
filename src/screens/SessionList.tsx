import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp } from 'ink';
import open from 'open';
import { sortByCreated } from '../api/devin.js';
import { isAwaiting, isWorking, loadAutomations, loadSessions } from '../actions.js';
import { padRight, shortId, truncate, wrapText } from '../format.js';
import { parsePrUrl } from '../git.js';
import { COMPLETED_TAG, fmtSeverity, hasPr, primaryPr, remediationOf, severityColor, type Remediation, type Resolution, type Severity } from '../remediation.js';
import { formatNextRun, nextRunOf } from '../rrule.js';
import { getState, push, setState, setStatus, useStore } from '../store.js';
import type { AutomationInfo, Message, Session } from '../types.js';
import { ErrorBanner, Header, KeyHints, Loading, StatusLine, useKeys, useTerminalSize, Working } from '../components/ui.js';

/** How often the list re-polls the API while any cloud session is still working. */
export const WORKING_POLL_MS = 10_000;
/** How often the automation indicators are re-fetched (their next run also ticks locally every minute). */
export const AUTOMATIONS_POLL_MS = 5 * 60_000;

/** Automation indicator rows worth showing: the ones the API returned. An automation that couldn't be fetched is simply hidden. */
export function shownAutomations(autos: AutomationInfo[]): AutomationInfo[] {
  return autos.filter((a) => a.error === null);
}

/** The two texts of an automation indicator row: its title, and when it fires next in the viewer's time zone. */
export function automationRow(a: AutomationInfo, now: number = Date.now(), tz?: string): { title: string; next: string; muted: boolean } {
  const title = a.name ?? `automation ${shortId(a.id.replace(/^auto-/, ''))}`;
  if (!a.enabled) return { title, next: 'disabled', muted: true };
  const ts = nextRunOf(a.recurrences, now);
  return { title, next: ts === null ? 'no schedule' : `next ${formatNextRun(ts, now, tz)}`, muted: ts === null };
}

/**
 * Sessions worth acting on: those with a PR. `showAll` also includes PR-less sessions.
 * `messages` holds any transcripts already fetched, so a PR published only in a
 * session's final message counts once that session has been opened.
 */
export function visibleSessions(sessions: Session[], showAll: boolean, messages: Record<string, Message[]> = {}): Session[] {
  return sortByCreated(sessions.filter((s) => showAll || hasPr(s, messages[s.session_id])));
}

export type RowStatus = { label: string; color: 'green' | 'magenta' | 'yellow' | 'red' | 'cyan' | 'gray'; working?: boolean };

/**
 * One word of status per row: `working` (with a spinner) while the cloud session
 * is active, `completed` once its issue was marked complete, else the PR state
 * when there is a PR, else the session status. A live session parked for
 * instructions reads exactly like a suspended one with the same PR.
 */
export function rowStatus(s: Session, messages?: Message[] | null): RowStatus {
  if (isWorking(s)) return { label: 'working', color: 'yellow', working: true };
  if (s.tags?.includes(COMPLETED_TAG)) return { label: 'completed', color: 'cyan' };
  const pr = primaryPr(s, remediationOf(s, messages).record);
  if (pr) {
    const state = (pr.pr_state || '').toLowerCase();
    if (state === 'merged') return { label: 'merged', color: 'magenta' };
    if (state === 'draft') return { label: 'draft', color: 'yellow' };
    if (state === 'closed') return { label: 'closed', color: 'red' };
    return { label: state || 'pr', color: 'green' };
  }
  return { label: s.status === 'suspended' || isAwaiting(s) ? 'no PR' : s.status, color: 'gray' };
}

const STATUS_COL = 9;
const SEVERITY_COL = 9;
/** Below this many columns there is no room for the preview pane next to the list. */
export const PREVIEW_MIN_COLUMNS = 100;

export type PreviewLine = { text: string; color?: 'green' | 'magenta' | 'yellow' | 'red' | 'cyan'; dim?: boolean; bold?: boolean };

/**
 * The triage preview of the highlighted session: what the finding is and what the
 * fix does, cut to `height` lines. Only what the record says, nothing derived.
 */
export function previewLines(s: Session, rem: Remediation, messages: Message[] | undefined, width: number, height: number): PreviewLine[] {
  const st = rowStatus(s, messages);
  const pr = primaryPr(s, rem.record);
  const head = [rem.severity && fmtSeverity(rem.severity), rem.finding_id, st.label].filter(Boolean).join(' · ');
  const out: PreviewLine[] = [...wrapText(s.title, width).map((text) => ({ text, bold: true })), { text: head, color: st.color === 'gray' ? undefined : st.color, dim: st.color === 'gray' }];
  if (pr) {
    const n = parsePrUrl(pr.pr_url)?.number;
    out.push({ text: truncate(`PR ${n ? `#${n} ` : ''}${pr.pr_url}`, width), color: 'cyan' });
  }
  const f = rem.finding;
  const section = (label: string, text: string) => {
    out.push({ text: '', dim: true }, { text: label, dim: true }, ...wrapText(text || '—', width).map((t) => ({ text: t })));
  };
  if (f) {
    section('Issue', f.issue);
    section('Suggested improvement', f.suggested_improvement);
    if (f.files.length) section('Files', f.files.join(', '));
  } else {
    out.push({ text: '' }, ...wrapText(rem.record ? 'no finding metadata on this session' : 'no remediation record yet — open it for the transcript', width).map((t) => ({ text: t, dim: true })));
  }
  if (out.length > height) return [...out.slice(0, Math.max(0, height - 1)), { text: '…', dim: true }];
  return out;
}

/** The severity cell of a row: `CRIT`/`HIGH`/… coloured by severity, `—` dimmed when the session carries none. */
export function severityCell(sev: Severity | null): { label: string; color?: 'red' | 'yellow' | 'blue'; dim: boolean } {
  const color = severityColor(sev);
  return { label: fmtSeverity(sev), color, dim: color === undefined };
}

export function formatRow(s: Session, width: number, messages?: Message[] | null): string {
  const st = rowStatus(s, messages);
  const sev = severityCell(remediationOf(s, messages).severity);
  const fixed = `${padRight(st.working ? `⟳ ${st.label}` : st.label, STATUS_COL)} ${padRight(sev.label, SEVERITY_COL)} `;
  return fixed + truncate(s.title, Math.max(8, width - fixed.length));
}

export function headerRow(width: number): string {
  const fixed = `${padRight('status', STATUS_COL)} ${padRight('severity', SEVERITY_COL)} `;
  return fixed + truncate('title', Math.max(8, width - fixed.length));
}

export function SessionList() {
  const s = useStore();
  const { exit } = useApp();
  const { columns, rows } = useTerminalSize();

  const rowsList = useMemo(() => visibleSessions(s.sessions, s.showAll, s.messages), [s.sessions, s.showAll, s.messages]);
  // One cursor over the automation rows (first) and the session rows.
  const autos = useMemo(() => shownAutomations(s.automations), [s.automations]);
  const total = autos.length + rowsList.length;
  const cursor = Math.min(s.cursor, Math.max(0, total - 1));
  const sessionCursor = cursor - autos.length;
  const preview = columns >= PREVIEW_MIN_COLUMNS;
  const previewWidth = preview ? Math.min(60, Math.floor(columns * 0.42)) : 0;
  const width = Math.max(40, columns - 2 - (preview ? previewWidth + 1 : 0));
  const listHeight = Math.max(3, rows - 9 - s.warnings.length - (autos.length ? autos.length + 1 : 0));
  const top = Math.max(0, Math.min(sessionCursor - Math.floor(listHeight / 2), rowsList.length - listHeight));
  const window = rowsList.slice(top, top + listHeight);

  useEffect(() => {
    if (s.sessions.length === 0 && !s.loading && !s.error) void loadSessions();
  }, []);

  // Automations load once the first session load has settled (sessions reveal the org id), then every few minutes.
  const autosLoaded = useRef(false);
  useEffect(() => {
    if (autosLoaded.current || getState().loading) return;
    autosLoaded.current = true;
    void loadAutomations();
  }, [s.loading]);
  const [now, setNow] = useState(() => Date.now());
  // Re-fetch keyed on the configured automations, not the shown ones, so a hidden (failed) one keeps being retried.
  useEffect(() => {
    if (!s.automations.length) return;
    const tick = setInterval(() => setNow(Date.now()), 60_000);
    const poll = setInterval(() => void loadAutomations(), AUTOMATIONS_POLL_MS);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [s.automations.length]);

  // Poll while anything tagged is still working (a PR-less session may gain its PR); only mention it when a visible row is.
  const anyWorking = s.sessions.some(isWorking);
  const visibleWorking = rowsList.some(isWorking);
  useEffect(() => {
    if (!anyWorking) return;
    const t = setInterval(() => void loadSessions({ quiet: true }), WORKING_POLL_MS);
    return () => clearInterval(t);
  }, [anyWorking]);

  const move = (d: number) => setState((cur) => ({ cursor: Math.max(0, Math.min(total - 1, Math.min(cur.cursor, total - 1) + d)) }));

  const select = () => {
    const auto = autos[cursor];
    if (auto) {
      void open(auto.latestRunUrl);
      return setStatus(`opened ${auto.latestRunUrl}`);
    }
    const sess = rowsList[sessionCursor];
    if (sess) push({ name: 'detail', sessionId: sess.session_id });
  };
  const hovered = autos[cursor] ? undefined : rowsList[sessionCursor];
  const jump = (action: 'deploy' | 'adjust') => {
    if (!hovered) return;
    push(action === 'deploy' ? { name: 'launch', sessionId: hovered.session_id, action } : { name: 'adjust', sessionId: hovered.session_id });
  };
  const resolve = (resolution: Resolution) => {
    if (hovered) push({ name: 'resolve', sessionId: hovered.session_id, resolution });
  };
  const openHovered = () => {
    if (!hovered) return;
    void open(hovered.url);
    setStatus(`opened ${hovered.url}`);
  };

  useKeys((input, key) => {
      if (input === 'q') return exit();
      if (key.upArrow || input === 'k') return move(-1);
      if (key.downArrow || input === 'j') return move(1);
      if (key.pageUp) return move(-listHeight);
      if (key.pageDown) return move(listHeight);
      if (input === 'g') return setState({ cursor: 0 });
      if (input === 'G') return setState({ cursor: total - 1 });
      if (key.return) return select();
      if (input === 'a') return setState({ showAll: !s.showAll, cursor: 0 });
      if (input === 'r') {
        void loadSessions();
        return void loadAutomations();
      }
      if (input === 's') return push({ name: 'settings' });
      if (input === 'd') return jump('deploy');
      if (input === 'm') return jump('adjust');
      if (input === 'o') return openHovered();
      if (input === 'C') return resolve('complete');
      if (input === 'D') return resolve('delete');
  });

  const previewBody = hovered
    ? previewLines(hovered, remediationOf(hovered, s.messages[hovered.session_id]), s.messages[hovered.session_id], Math.max(10, previewWidth - 4), Math.max(4, listHeight + (autos.length ? autos.length + 1 : 0) - 3))
    : [];

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle={s.showAll ? 'all sessions' : 'with PR'} />
      <Box marginTop={1}>
      <Box flexDirection="column" width={width}>
        {autos.length ? (
          <Box flexDirection="column" marginBottom={1}>
            {autos.map((a, i) => {
              const selected = i === cursor;
              const row = automationRow(a, now);
              const nextWidth = Math.min(40, Math.max(12, Math.floor(width / 3)));
              const titleWidth = Math.max(8, width - 4 - nextWidth - 1);
              return (
                <Box key={a.id}>
                  <Text inverse={selected} color={selected ? 'cyan' : undefined}>{selected ? '▸ ' : '  '}</Text>
                  <Text inverse={selected} color="magenta">⚙ </Text>
                  <Text inverse={selected} bold={selected} wrap="truncate">{padRight(truncate(row.title, titleWidth), titleWidth)}</Text>
                  <Text inverse={selected} color={row.muted ? undefined : 'yellow'} dimColor={row.muted && !selected} wrap="truncate"> {truncate(row.next, nextWidth)}</Text>
                </Box>
              );
            })}
          </Box>
        ) : null}
        {s.loading ? <Loading label={`loading sessions tagged "${s.tag}"…`} /> : null}
        {s.error ? <ErrorBanner message={`${s.error} — press r to retry`} /> : null}
        {!s.loading && !s.error ? (
          <Box flexDirection="column">
            <Text dimColor underline>{headerRow(width)}</Text>
            {rowsList.length === 0 ? (
              <Text dimColor>no sessions {s.showAll ? '' : 'with a PR '}tagged "{s.tag}". {s.showAll ? '' : 'Press a to show all sessions.'}</Text>
            ) : (
              window.map((sess, i) => {
                const idx = top + i;
                const selected = idx === sessionCursor;
                const st = rowStatus(sess, s.messages[sess.session_id]);
                const sev = severityCell(remediationOf(sess, s.messages[sess.session_id]).severity);
                const titleWidth = Math.max(8, width - 2 - STATUS_COL - 1 - SEVERITY_COL - 1);
                return (
                  <Box key={sess.session_id}>
                    <Text inverse={selected} color={selected ? 'cyan' : undefined}>{selected ? '▸ ' : '  '}</Text>
                    {st.working ? (
                      <Text inverse={selected}>
                        <Working />
                        <Text color={st.color}> {padRight(st.label, STATUS_COL - 2)}</Text>
                      </Text>
                    ) : (
                      <Text color={st.color} inverse={selected}>{padRight(st.label, STATUS_COL)}</Text>
                    )}
                    <Text inverse={selected} color={sev.color} dimColor={sev.dim && !selected}> {padRight(sev.label, SEVERITY_COL)}</Text>
                    <Text inverse={selected} bold={selected} dimColor={st.color === 'gray' && !selected} wrap="truncate"> {truncate(sess.title, titleWidth)}</Text>
                  </Box>
                );
              })
            )}
            {rowsList.length > listHeight ? <Text dimColor>{Math.max(0, sessionCursor) + 1}/{rowsList.length}</Text> : null}
          </Box>
        ) : null}
      </Box>
      {preview ? (
        <Box flexDirection="column" width={previewWidth} marginLeft={1} borderStyle="round" borderColor={hovered ? 'cyan' : 'gray'} paddingX={1}>
          {hovered ? (
            <>
              {previewBody.map((l, i) => (
                <Text key={i} color={l.color} dimColor={l.dim} bold={l.bold} wrap="truncate">{l.text || ' '}</Text>
              ))}
              <Box flexGrow={1} />
              <KeyHints hints={[['d', 'deploy'], ['m', 'make adjustments'], ['o', 'view session'], ['Enter', 'details']]} />
              <KeyHints dim hints={[['C', 'mark complete'], ['D', 'delete']]} />
            </>
          ) : (
            <Text dimColor>{autos[cursor] ? 'Enter opens the latest run' : 'select a session to preview it'}</Text>
          )}
        </Box>
      ) : null}
      </Box>
      <Box marginTop={1} flexDirection="column">
        <StatusLine />
        <KeyHints hints={[['↑↓', 'select'], ['Enter', autos[cursor] ? 'open latest run' : 'open it'], ...(hovered && !preview ? ([['d', 'deploy'], ['m', 'adjust'], ['o', 'view session'], ['C', 'mark complete'], ['D', 'delete']] as [string, string][]) : []), ['q', 'quit']]} extra={visibleWorking ? 'cloud working — auto-refreshing' : undefined} />
        <KeyHints dim hints={[['a', s.showAll ? 'with PR only' : 'all sessions'], ['r', 'refresh'], ['s', 'settings']]} />
      </Box>
    </Box>
  );
}
