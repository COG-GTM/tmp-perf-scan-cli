import React, { useState } from 'react';
import { Box, Text } from 'ink';
import { TextField as TextInput } from '../components/TextField.js';
import { DevinApi } from '../api/devin.js';
import { ENV_ORG_ID, effectiveApiKey, effectiveOrgId, envApiKeySource, envOrgIdSource, maskKey, normalizeAutomationId, normalizeOrgId } from '../config.js';
import { changeCredentials, loadAutomations, loadSessions, updateConfig, updatePlaybooks } from '../actions.js';
import { messagesEnabledAfter } from '../onboarding.js';
import { OWNER_REPO_RE, absoluteRepoPath, repoMappingWarning, withRepoMapping } from '../git.js';
import { DEFAULT_DEPLOY_PLAYBOOK, isDefaultPlaybook, updateDeployPlaybook } from '../playbooks.js';
import { pop, push, setState, setStatus, useStore } from '../store.js';
import type { PermCheck } from '../types.js';
import { Header, KeyHints, Loading, PermChecklist, StatusLine, useKeys } from '../components/ui.js';

type Row =
  | { kind: 'orgId' }
  | { kind: 'key' }
  | { kind: 'tag' }
  | { kind: 'repo'; ownerRepo: string }
  | { kind: 'addRepo' }
  | { kind: 'devinExtraArgs' }
  | { kind: 'deployPlaybook' }
  | { kind: 'scanAutomationId' }
  | { kind: 'info'; label: string; value: string };

type Edit =
  | { kind: 'text'; row: Row; value: string }
  | { kind: 'repo'; ownerRepo: string; path: string; field: 'ownerRepo' | 'path'; original: string | null }
  | { kind: 'confirmDelete'; ownerRepo: string }
  | { kind: 'confirmReset' }
  | { kind: 'validating' }
  | { kind: 'checks'; checks: PermCheck[] };

type Hint = [key: string, label: string];

/** Only the actions that apply to the highlighted row are offered. */
export function rowHints(kind: Row['kind'], opts: { customPlaybook: boolean }): Hint[] {
  switch (kind) {
    case 'key': return [['Enter', 'change key'], ['v', 're-validate']];
    case 'repo': return [['Enter', 'edit path'], ['d', 'delete mapping']];
    case 'addRepo': return [['Enter', 'add repo mapping']];
    case 'deployPlaybook': return opts.customPlaybook ? [['Enter', 'edit playbook'], ['r', 'restore default']] : [['Enter', 'edit playbook']];
    case 'info': return [];
    default: return [['Enter', 'edit']];
  }
}

function editHints(edit: Edit | null): Hint[] | null {
  switch (edit?.kind) {
    case 'text': return [['Enter', 'save'], ['Esc', 'cancel']];
    case 'repo': return [['Tab', 'next field'], ['Enter', 'save'], ['Esc', 'cancel']];
    case 'confirmDelete':
    case 'confirmReset': return [['y', 'confirm'], ['n', 'cancel']];
    case 'validating': return [];
    case 'checks': return [['Enter', 'dismiss']];
    default: return null;
  }
}

/** Remembered across mounts so returning from the playbook editor lands on the same row. */
let lastCursor = 0;

export function Settings() {
  const s = useStore();
  const [cursor, setCursorState] = useState(lastCursor);
  const setCursor = (update: (c: number) => number) =>
    setCursorState((c) => {
      lastCursor = update(c);
      return lastCursor;
    });
  const [edit, setEdit] = useState<Edit | null>(null);
  const envKeyName = envApiKeySource();
  const envOrg = envOrgIdSource() !== null;

  const repoRows: Row[] = Object.keys(s.config.repos).sort().map((ownerRepo) => ({ kind: 'repo', ownerRepo }));
  const rows: Row[] = [
    { kind: 'orgId' },
    { kind: 'key' },
    { kind: 'tag' },
    ...repoRows,
    { kind: 'addRepo' },
    { kind: 'devinExtraArgs' },
    { kind: 'deployPlaybook' },
    { kind: 'scanAutomationId' },
    { kind: 'info', label: 'devin on PATH', value: s.devinOnPath ? '✓' : '✗ install the Devin CLI to launch sessions' },
    { kind: 'info', label: 'config file', value: s.configPath },
  ];
  const row = rows[Math.min(cursor, rows.length - 1)];
  const deployPb = s.playbooks.deploy;
  const customPlaybook = !isDefaultPlaybook(deployPb);

  function startEdit() {
    switch (row.kind) {
      case 'key':
        return push({ name: 'setup', reason: 'Enter a new key; it is validated before saving.' });
      case 'orgId':
        if (envOrg) return setStatus(`organization id is pinned by ${ENV_ORG_ID} — unset it to edit`);
        return setEdit({ kind: 'text', row, value: s.config.orgId });
      case 'tag':
        return setEdit({ kind: 'text', row, value: s.config.tag });
      case 'devinExtraArgs':
        return setEdit({ kind: 'text', row, value: s.config.devinExtraArgs });
      case 'deployPlaybook':
        return push({ name: 'playbookEdit' });
      case 'scanAutomationId':
        return setEdit({ kind: 'text', row, value: s.config.scanAutomationId });
      case 'repo':
        return setEdit({ kind: 'repo', ownerRepo: row.ownerRepo, path: s.config.repos[row.ownerRepo], field: 'path', original: row.ownerRepo });
      case 'addRepo':
        return setEdit({ kind: 'repo', ownerRepo: '', path: '', field: 'ownerRepo', original: null });
      default:
        return;
    }
  }

  function commitText(value: string) {
    if (edit?.kind !== 'text') return;
    const v = value.trim();
    if (edit.row.kind === 'tag' && v) {
      updateConfig({ tag: v });
      setState({ tag: v, sessions: [], cursor: 0 });
      void loadSessions();
    } else if (edit.row.kind === 'orgId') {
      const orgId = normalizeOrgId(v);
      setEdit(null);
      if (!orgId) return setStatus('an organization id is required — unchanged');
      changeCredentials({ orgId });
      return setStatus(`saved ${orgId}`);
    } else if (edit.row.kind === 'devinExtraArgs') updateConfig({ devinExtraArgs: v });
    else if (edit.row.kind === 'scanAutomationId') {
      const id = normalizeAutomationId(v);
      updateConfig({ scanAutomationId: id });
      void loadAutomations();
      setEdit(null);
      return setStatus(id ? `saved ${id}` : 'cleared');
    }
    setEdit(null);
    setStatus('saved');
  }

  function resetPlaybook() {
    updatePlaybooks(updateDeployPlaybook(s.playbooks, DEFAULT_DEPLOY_PLAYBOOK));
    setStatus(`deploy playbook restored to "${DEFAULT_DEPLOY_PLAYBOOK.name}"`);
  }

  function commitRepo() {
    if (edit?.kind !== 'repo') return;
    const ownerRepo = edit.ownerRepo.trim();
    if (!OWNER_REPO_RE.test(ownerRepo)) return setStatus('error: repo must look like owner/repo');
    if (!edit.path.trim()) return setStatus('error: path is required');
    const p = absoluteRepoPath(edit.path);
    const repos = { ...s.config.repos };
    if (edit.original) delete repos[edit.original];
    updateConfig({ repos: withRepoMapping(repos, ownerRepo, p) });
    const warn = repoMappingWarning(ownerRepo, p);
    setStatus(warn ? `saved with warning: ${warn}` : `saved ${ownerRepo} → ${p}`);
    setEdit(null);
  }

  async function revalidate() {
    setEdit({ kind: 'validating' });
    const checks = await new DevinApi(effectiveApiKey(s.config), effectiveOrgId(s.config)).validateKey(s.config.tag);
    updateConfig({ messagesEnabled: messagesEnabledAfter(checks, s.config.messagesEnabled) });
    setEdit({ kind: 'checks', checks });
  }

  useKeys(
    (input, key) => {
      if (edit?.kind === 'checks') {
        if (key.escape || key.return) setEdit(null);
        return;
      }
      if (edit?.kind === 'confirmDelete') {
        if (input === 'y') {
          const repos = { ...s.config.repos };
          delete repos[edit.ownerRepo];
          updateConfig({ repos });
          setCursor((c) => Math.max(0, c - 1));
          setStatus(`removed mapping for ${edit.ownerRepo}`);
        }
        setEdit(null);
        return;
      }
      if (edit?.kind === 'confirmReset') {
        if (input === 'y') resetPlaybook();
        setEdit(null);
        return;
      }
      if (edit?.kind === 'repo') {
        if (key.escape) setEdit(null);
        else if (key.tab) setEdit({ ...edit, field: edit.field === 'ownerRepo' ? 'path' : 'ownerRepo' });
        return;
      }
      if (edit) {
        if (key.escape) setEdit(null);
        return;
      }
      if (key.escape || input === 'q') {
        lastCursor = 0;
        return pop();
      }
      if (key.upArrow || input === 'k') return setCursor((c) => Math.max(0, c - 1));
      if (key.downArrow || input === 'j') return setCursor((c) => Math.min(rows.length - 1, c + 1));
      if (key.return) return startEdit();
      if (input === 'v' && row.kind === 'key') return void revalidate();
      if (input === 'd' && row.kind === 'repo') return setEdit({ kind: 'confirmDelete', ownerRepo: row.ownerRepo });
      if (input === 'r' && row.kind === 'deployPlaybook' && customPlaybook) return setEdit({ kind: 'confirmReset' });
    },
    { isActive: true },
  );

  const label = (r: Row): string => {
    switch (r.kind) {
      case 'orgId': return 'organization id';
      case 'key': return 'API key';
      case 'tag': return 'tag';
      case 'repo': return `repo ${r.ownerRepo}`;
      case 'addRepo': return '+ add repo mapping';
      case 'devinExtraArgs': return 'devin CLI extra args';
      case 'deployPlaybook': return 'deploy playbook';
      case 'scanAutomationId': return 'scan automation id';
      case 'info': return r.label;
    }
  };
  const automationValue = (id: string): string => {
    if (!id) return '(unset — paste the id or URL from app.devin.ai/automations)';
    const info = s.automations.find((a) => a.role === 'scan');
    return info?.name ? `${id}  ${info.name}` : info?.error ? `${id}  ⚠ ${info.error}` : id;
  };
  const value = (r: Row): string => {
    switch (r.kind) {
      case 'orgId': return `${effectiveOrgId(s.config) || '(unset — org_… from app.devin.ai → Settings)'}${envOrg ? ` (from ${ENV_ORG_ID})` : ''}`;
      case 'key': return `${maskKey(effectiveApiKey(s.config))}${envKeyName ? ` (from ${envKeyName})` : ''}${s.config.messagesEnabled ? '' : ' · messages disabled'}`;
      case 'tag': return s.config.tag + (s.tag !== s.config.tag ? `  (viewing: ${s.tag})` : '');
      case 'repo': {
        const p = s.config.repos[r.ownerRepo];
        const warn = repoMappingWarning(r.ownerRepo, p);
        return `${p}${warn ? `  ⚠ ${warn}` : '  ✓'}`;
      }
      case 'addRepo': return '';
      case 'devinExtraArgs': return s.config.devinExtraArgs || '(none, e.g. --model opus)';
      case 'deployPlaybook':
        return `${deployPb.name}${customPlaybook ? '  (edited)' : '  (default)'}`;
      case 'scanAutomationId': return automationValue(s.config.scanAutomationId);
      case 'info': return r.value;
    }
  };

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle="settings" />
      <Box marginTop={1} flexDirection="column">
        {rows.map((r, i) => {
          const sel = i === cursor && !edit;
          return (
            <Box key={i}>
              <Box width={30} flexShrink={0}><Text inverse={sel} dimColor={r.kind === 'info'} wrap="truncate">{sel ? '▸ ' : '  '}{label(r)}</Text></Box>
              <Box flexGrow={1}><Text wrap="truncate-end" dimColor={r.kind === 'info'}>{value(r)}</Text></Box>
            </Box>
          );
        })}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {edit?.kind === 'text' ? (
          <Box>
            <Text color="cyan">{label(edit.row).trim()} › </Text>
            <TextInput value={edit.value} onChange={(v) => setEdit({ ...edit, value: v })} onSubmit={commitText} />
          </Box>
        ) : null}
        {edit?.kind === 'repo' ? (
          <Box flexDirection="column">
            <Box>
              <Text color={edit.field === 'ownerRepo' ? 'cyan' : undefined}>owner/repo › </Text>
              <TextInput value={edit.ownerRepo} focus={edit.field === 'ownerRepo'} onChange={(v) => setEdit({ ...edit, ownerRepo: v })} onSubmit={() => setEdit({ ...edit, field: 'path' })} placeholder="COG-GTM/metamask-mobile" />
            </Box>
            <Box>
              <Text color={edit.field === 'path' ? 'cyan' : undefined}>local path › </Text>
              <TextInput value={edit.path} focus={edit.field === 'path'} onChange={(v) => setEdit({ ...edit, path: v })} onSubmit={commitRepo} placeholder="/abs/path/to/checkout" />
            </Box>
            <Text dimColor>Tab switches field · Enter on path saves · Esc cancels</Text>
          </Box>
        ) : null}
        {edit?.kind === 'confirmDelete' ? <Text color="yellow">Delete mapping for {edit.ownerRepo}? y/N</Text> : null}
        {edit?.kind === 'confirmReset' ? <Text color="yellow">Discard your edits and restore the default deploy playbook? y/N</Text> : null}
        {edit?.kind === 'validating' ? <Loading label="re-validating key permissions…" /> : null}
        {edit?.kind === 'checks' ? (
          <Box flexDirection="column">
            <PermChecklist checks={edit.checks} />
            <Text dimColor>Enter/Esc to dismiss</Text>
          </Box>
        ) : null}
        <StatusLine />
        <KeyHints hints={editHints(edit) ?? [['↑↓', 'move'], ...rowHints(row.kind, { customPlaybook }), ['Esc', 'back']]} />
      </Box>
    </Box>
  );
}
