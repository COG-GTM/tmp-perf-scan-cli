import React from 'react';
import { Box, Text } from 'ink';
import { useStore } from './store.js';
import { Setup } from './screens/Setup.js';
import { SessionList } from './screens/SessionList.js';
import { SessionDetail } from './screens/SessionDetail.js';
import { Settings } from './screens/Settings.js';
import { Checkout } from './screens/Checkout.js';
import { Deploy } from './screens/Deploy.js';
import { Adjust } from './screens/Adjust.js';
import { PlaybookEdit } from './screens/PlaybookEdit.js';
import { Resolve } from './screens/Resolve.js';

function Screen() {
  const s = useStore();
  const screen = s.screens[s.screens.length - 1];
  switch (screen.name) {
    case 'setup':
      return <Setup reason={screen.reason} fromSettings={s.screens.length > 1} />;
    case 'list':
      return <SessionList />;
    case 'detail':
      return <SessionDetail key={screen.sessionId} sessionId={screen.sessionId} />;
    case 'settings':
      return <Settings />;
    case 'checkout':
      return <Checkout key={screen.sessionId} sessionId={screen.sessionId} />;
    case 'launch':
      return <Deploy key={screen.sessionId} sessionId={screen.sessionId} action={screen.action} />;
    case 'adjust':
      return <Adjust key={screen.sessionId} sessionId={screen.sessionId} />;
    case 'playbookEdit':
      return <PlaybookEdit />;
    case 'resolve':
      return <Resolve key={`${screen.sessionId}:${screen.resolution}`} sessionId={screen.sessionId} resolution={screen.resolution} />;
    default:
      return (
        <Box>
          <Text color="red">unknown screen</Text>
        </Box>
      );
  }
}

export function App() {
  return (
    <Box flexDirection="column">
      <Screen />
    </Box>
  );
}
