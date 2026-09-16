import React, { useState } from 'react';
import { Box, Text } from 'ink';
import { TextField as TextInput } from '../components/TextField.js';
import { terminal, updatePlaybooks } from '../actions.js';
import { wrapText } from '../format.js';
import { editInEditor } from '../launch.js';
import { updateDeployPlaybook } from '../playbooks.js';
import { pop, setStatus, useStore } from '../store.js';
import { TEMPLATE_VARS } from '../template.js';
import { Header, KeyHints, StatusLine, useKeys, useTerminalSize } from '../components/ui.js';

/** Edits the one deploy playbook. */
export function PlaybookEdit() {
  const s = useStore();
  const { columns } = useTerminalSize();
  const [name, setName] = useState(s.playbooks.deploy.name);
  const [prompt, setPrompt] = useState(s.playbooks.deploy.prompt);
  const [field, setField] = useState<'name' | 'prompt'>('prompt');
  const hasEditor = !!(process.env.VISUAL || process.env.EDITOR);

  function save() {
    const n = name.trim();
    if (!n) return setStatus('error: name is required');
    if (!prompt.trim()) return setStatus('error: prompt is required');
    updatePlaybooks(updateDeployPlaybook(s.playbooks, { name: n, prompt }));
    setStatus(`deploy playbook "${n}" saved`);
    pop();
  }

  function openEditor() {
    const result = editInEditor(prompt, terminal);
    if (result === null) return setStatus(hasEditor ? 'editor exited without saving' : 'no $EDITOR / $VISUAL set');
    setPrompt(result);
    setStatus('prompt updated from editor');
  }

  useKeys((ch, key) => {
    if (key.escape) return pop();
    if (key.tab) return setField(field === 'name' ? 'prompt' : 'name');
    if (key.ctrl && ch === 's') return save();
    if (key.ctrl && ch === 'o') return openEditor();
  });

  const promptLines = wrapText(prompt || '(empty)', Math.max(40, columns - 6));

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle="deploy playbook" />
      <Box marginTop={1} flexDirection="column">
        <Box>
          <Text color={field === 'name' ? 'cyan' : undefined}>name   › </Text>
          <TextInput value={name} onChange={setName} focus={field === 'name'} onSubmit={() => setField('prompt')} placeholder="short name" />
        </Box>
        <Box>
          <Text color={field === 'prompt' ? 'cyan' : undefined}>prompt › </Text>
          <TextInput value={prompt} onChange={setPrompt} focus={field === 'prompt'} onSubmit={save} placeholder="prompt template; Enter saves" />
        </Box>
        <Box marginTop={1} borderStyle="round" borderColor="gray" flexDirection="column" paddingX={1}>
          {promptLines.slice(0, 12).map((l, i) => <Text key={i}>{l}</Text>)}
          {promptLines.length > 12 ? <Text dimColor>… {promptLines.length - 12} more lines</Text> : null}
        </Box>
        <Text dimColor wrap="wrap">vars: {TEMPLATE_VARS.map((v) => `{{${v}}}`).join(' ')}</Text>
        {hasEditor ? <Text dimColor>Ctrl+O opens the prompt in {process.env.VISUAL || process.env.EDITOR} for multi-line editing</Text> : <Text dimColor>set $EDITOR to enable multi-line editing with Ctrl+O</Text>}
      </Box>
      <Box marginTop={1} flexDirection="column">
        <StatusLine />
        <KeyHints hints={[['Tab', 'switch field'], ['Enter', 'save (on prompt)'], ['Ctrl+S', 'save'], ['Ctrl+O', '$EDITOR'], ['Esc', 'cancel']]} />
      </Box>
    </Box>
  );
}
