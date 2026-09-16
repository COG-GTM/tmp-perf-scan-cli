import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { refreshSession, resolveSession, TagsChangedError } from '../actions.js';
import { shortId } from '../format.js';
import { COMPLETED_TAG, resolvedTags, type Resolution } from '../remediation.js';
import { pop, popToList, useStore } from '../store.js';
import type { Session } from '../types.js';
import { Header, KeyHints, Loading, StatusLine, useKeys } from '../components/ui.js';

/** What the confirmation asks and what the list says once it is done; `leaves` is whether the row will drop out of the current list. */
export function resolutionCopy(resolution: Resolution, tag: string, leaves = true): { title: string; question: string; done: string; color: 'red' | 'green' } {
  const where = leaves ? 'The session drops out of this list' : 'The session stays in this list';
  return resolution === 'delete'
    ? { title: 'Delete issue', question: `Remove the "${tag}" tag from this session? ${where}; the cloud session and its PR are untouched.`, done: 'deleted', color: 'red' }
    : tag === COMPLETED_TAG
      ? { title: 'Mark issue complete', question: `This session already carries "${COMPLETED_TAG}". Re-apply it? Nothing else changes.`, done: 'completed', color: 'green' }
      : { title: 'Mark issue complete', question: `You are marking this complete and it will be ${leaves ? 'removed from' : 'staying in'} this list`, done: 'completed', color: 'green' };
}

/** The session's tags now and after the change, for the confirmation summary. */
export function tagChange(session: Pick<Session, 'tags'>, tag: string, resolution: Resolution): { before: string; after: string } {
  return {
    before: `tags  ${(session.tags ?? []).join(', ') || '—'}`,
    after: `  →   ${resolvedTags(session.tags, tag, resolution).join(', ') || '—'}`,
  };
}

/**
 * Confirmation screen for deleting or completing an issue: y does it, anything
 * else backs out. The session is re-read from the cloud on entry so the tags
 * previewed here are the ones the change is computed from.
 */
export function Resolve({ sessionId, resolution }: { sessionId: string; resolution: Resolution }) {
  const s = useStore();
  const session = s.sessions.find((x) => x.session_id === sessionId);
  const [fresh, setFresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const copy = resolutionCopy(resolution, s.tag, !resolvedTags(session?.tags, s.tag, resolution).includes(s.tag));

  const refresh = () => {
    setBusy(true);
    setError(null);
    refreshSession(sessionId)
      .then(() => setFresh(true))
      .catch((e) => setError(`couldn't refresh tags: ${(e as Error).message}`))
      .finally(() => setBusy(false));
  };
  useEffect(refresh, [sessionId]);

  const confirm = () => {
    if (!session || busy || !fresh) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    resolveSession(sessionId, resolution)
      .then(() => popToList(`${copy.done} "${session.title}"`))
      .catch((e) => {
        if (e instanceof TagsChangedError) setNotice(e.message);
        else setError((e as Error).message);
        setBusy(false);
      });
  };

  useKeys((input, key) => {
    if (busy) return;
    if (key.escape || input === 'n' || input === 'N') return pop();
    if (!fresh) {
      if (input === 'r') return refresh();
      return;
    }
    if (input === 'y' || input === 'Y') return confirm();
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

  const { before, after } = tagChange(session, s.tag, resolution);

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle={`session ${shortId(session.session_id)}`} />
      <Box marginTop={1} flexDirection="column">
        <Text color={copy.color} bold>{copy.title}</Text>
        <Text bold wrap="truncate">{session.title}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text wrap="wrap">{copy.question}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text dimColor wrap="truncate">{before}</Text>
        <Text color={copy.color} wrap="truncate">{after}</Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        {busy ? <Loading label={!fresh ? 'checking current tags…' : resolution === 'delete' ? 'removing tag…' : 'marking complete…'} /> : null}
        {notice ? <Text color="yellow">{notice}</Text> : null}
        {error ? <Text color="red">{error} — press {fresh ? 'y' : 'r'} to retry</Text> : null}
        <StatusLine />
        <KeyHints hints={fresh ? [['y', resolution === 'delete' ? 'yes, delete' : 'yes, mark complete'], ['n / Esc', 'cancel']] : [['r', 'retry'], ['n / Esc', 'cancel']]} />
      </Box>
    </Box>
  );
}
