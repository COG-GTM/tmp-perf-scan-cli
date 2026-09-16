import React, { useState } from 'react';
import { Box, Text } from 'ink';
import open from 'open';
import { TextField as TextInput } from '../components/TextField.js';
import { continueInCloud, loadSessions } from '../actions.js';
import { shortId } from '../format.js';
import { pop, setState, setStatus, useStore } from '../store.js';
import type { Session } from '../types.js';
import { Header, KeyHints, Loading, StatusLine, useKeys, useTerminalSize } from '../components/ui.js';

type Mode = { kind: 'input' } | { kind: 'sending' } | { kind: 'cloudLink'; session: Session };

/**
 * Make adjustments → cloud: one free-form input, appended as a message to the
 * session that made the PR. Its link is shown (Enter opens it), then we return
 * to the list, where the session now shows as working. Nothing runs locally here.
 */
export function Adjust({ sessionId }: { sessionId: string }) {
  const s = useStore();
  const { columns } = useTerminalSize();
  const session = s.sessions.find((x) => x.session_id === sessionId);
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<Mode>({ kind: 'input' });
  const width = Math.max(60, columns - 4);

  async function send(v: string) {
    const message = v.trim();
    if (!message) return setStatus('type what to change, then Enter — Esc cancels');
    setMode({ kind: 'sending' });
    try {
      const updated = await continueInCloud(sessionId, message);
      setInput('');
      setMode({ kind: 'cloudLink', session: updated });
    } catch (e) {
      setStatus(`error: ${(e as Error).message}`);
      setMode({ kind: 'input' });
    }
  }

  function backToList() {
    setState({ screens: [{ name: 'list' }] });
    void loadSessions({ quiet: true });
  }

  useKeys((_ch, key) => {
    if (mode.kind === 'cloudLink') {
      if (key.return) {
        void open(mode.session.url);
        setStatus(`opened ${mode.session.url}`);
      }
      if (key.return || key.escape) return backToList();
      return;
    }
    if (mode.kind === 'input' && key.escape) return pop();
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

  if (mode.kind === 'cloudLink') {
    return (
      <Box flexDirection="column" paddingX={1}>
        <Header subtitle={`adjust · ${shortId(sessionId)}`} />
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor="blue" paddingX={1}>
          <Text bold color="blue">☁ Sent to the cloud session</Text>
          <Text wrap="truncate">{mode.session.title}</Text>
          <Text>
            <Text dimColor>status </Text>
            <Text color="yellow">{mode.session.status}</Text>
            {mode.session.status_detail ? <Text dimColor> · {mode.session.status_detail}</Text> : null}
          </Text>
          <Text color="cyan" underline>{mode.session.url}</Text>
        </Box>
        <Box marginTop={1} flexDirection="column">
          <Text color="green" bold>Enter  open it in the browser and go back to the list</Text>
          <Text dimColor>Esc    back to the list</Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle={`adjust · ${shortId(sessionId)}`} />
      <Box marginTop={1} flexDirection="column">
        <Text bold wrap="truncate">{session.title}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text bold color="blue">☁ Make adjustments</Text>
        <Text dimColor wrap="truncate">sent to the cloud session that made this PR; Devin keeps working there</Text>
        <Box borderStyle="round" borderColor="blue" paddingX={1} width={width}>
          <Text color="blue">› </Text>
          <TextInput value={input} onChange={setInput} focus={mode.kind === 'input'} onSubmit={(v) => void send(v)} placeholder="what should change? Enter sends · Esc cancels" />
        </Box>
      </Box>

      {mode.kind === 'sending' ? (
        <Box marginTop={1}><Loading label="sending to the cloud session…" /></Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        <StatusLine />
        <KeyHints hints={[['Enter', 'send to cloud'], ['Esc', 'back']]} />
      </Box>
    </Box>
  );
}
