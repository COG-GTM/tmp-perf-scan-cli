import React, { useState } from 'react';
import { Box, Text } from 'ink';
import { TextField as TextInput } from '../components/TextField.js';
import { DevinApi } from '../api/devin.js';
import { ENV_API_KEY, ENV_ORG_ID, effectiveApiKey, effectiveOrgId, envApiKeySource, maskKey, normalizeAutomationId, normalizeOrgId } from '../config.js';
import { changeCredentials, loadAutomations, loadSessions, updateConfig } from '../actions.js';
import { OWNER_REPO_RE, absoluteRepoPath, repoMappingWarning, withRepoMapping } from '../git.js';
import { envLocks, firstIncompleteStep, keyVerdict, messagesEnabledAfter, onboardingSteps, type OnboardingStepId } from '../onboarding.js';
import { pop, replace, setStatus, useStore } from '../store.js';
import type { PermCheck } from '../types.js';
import { Header, Hint, KeyHints, Loading, PermChecklist, StatusLine, useKeys } from '../components/ui.js';

type Step = OnboardingStepId | 'checking' | 'result' | 'done';

const ORDER: OnboardingStepId[] = ['org', 'key', 'repo', 'scan'];

function after(id: OnboardingStepId): Step {
  const next = ORDER[ORDER.indexOf(id) + 1];
  return next ?? 'done';
}

/**
 * First-run wizard. Required steps (org id, API key) gate the API; the rest
 * (repo mapping, scan automation id) can be skipped with Enter and set later in Settings.
 * From Settings it only re-collects the org id + key and returns.
 */
export function Setup({ reason, fromSettings }: { reason?: string; fromSettings?: boolean }) {
  const s = useStore();
  const steps = onboardingSteps(s.config);
  const [step, setStep] = useState<Step>(() => (fromSettings ? 'org' : firstIncompleteStep(steps)));
  const locks = envLocks();
  const [orgInput, setOrgInput] = useState(effectiveOrgId(s.config));
  const [key, setKey] = useState('');
  const orgId = locks.org ? effectiveOrgId(s.config) : normalizeOrgId(orgInput);
  const existingKey = effectiveApiKey(s.config);
  const envKeyName = envApiKeySource() ?? ENV_API_KEY;
  const [checks, setChecks] = useState<PermCheck[]>([]);
  const firstMapping = Object.entries(s.config.repos)[0];
  const [repoName, setRepoName] = useState(firstMapping?.[0] ?? '');
  const [repoPath, setRepoPath] = useState(firstMapping?.[1] ?? '');
  const [repoField, setRepoField] = useState<'ownerRepo' | 'path'>('ownerRepo');
  const [scan, setScan] = useState(s.config.scanAutomationId);

  const verdict = keyVerdict(checks);
  const canSave = verdict.canSave;
  const messagesOk = messagesEnabledAfter(checks, s.config.messagesEnabled);
  const stepIndex = ORDER.indexOf(step as OnboardingStepId);
  const progressIndex = step === 'checking' || step === 'result' ? ORDER.indexOf('key') : step === 'done' ? ORDER.length : stepIndex;

  function submitOrg() {
    if (orgId) setStep('key');
  }

  async function runChecks(k: string) {
    const candidate = locks.key ? existingKey : k.trim() || existingKey;
    if (!candidate || !orgId) return;
    setStep('checking');
    const result = await new DevinApi(candidate, orgId).validateKey(s.tag);
    setChecks(result);
    setStep('result');
  }

  function saveKey() {
    changeCredentials({
      orgId: locks.org ? s.config.orgId : orgId,
      apiKey: locks.key ? s.config.apiKey : key.trim() || s.config.apiKey,
      messagesEnabled: messagesOk,
    });
    if (fromSettings) return pop();
    setStep(after('key'));
  }

  /** Enter with both fields empty skips; otherwise both are required and the mapping is saved (with a warning if the path looks wrong). */
  function saveRepo() {
    const name = repoName.trim();
    const raw = repoPath.trim();
    if (!name && !raw) return setStep(after('repo'));
    if (!OWNER_REPO_RE.test(name)) {
      setRepoField('ownerRepo');
      return setStatus('error: repo must look like owner/repo (leave both empty to skip)');
    }
    if (!raw) {
      setRepoField('path');
      return setStatus('error: local path is required (leave both empty to skip)');
    }
    const p = absoluteRepoPath(raw);
    updateConfig({ repos: withRepoMapping(s.config.repos, name, p) });
    const warn = repoMappingWarning(name, p);
    setStatus(warn ? `saved with warning: ${warn}` : `saved ${name} → ${p}`);
    setStep(after('repo'));
  }

  function saveScan() {
    updateConfig({ scanAutomationId: normalizeAutomationId(scan) });
    setStep(after('scan'));
  }

  function finish() {
    replace({ name: 'list' });
    if (!s.loading && !s.sessions.length) void loadSessions();
    void loadAutomations();
  }

  useKeys((input, k) => {
    if (step === 'result') {
      if (k.return || input === 'y') {
        if (canSave) saveKey();
      } else if (input === 'r') {
        setStep('key');
      } else if (k.escape) {
        setStep('org');
      }
    } else if (step === 'done') {
      if (k.return) finish();
    } else if (step === 'org' && k.return && locks.org) {
      submitOrg();
    } else if (step === 'key' && k.return && locks.key) {
      void runChecks('');
    } else if (step === 'key' && k.escape) {
      setStep('org');
    } else if (step === 'org' && k.escape && fromSettings) {
      pop();
    } else if (step === 'repo' && k.tab) {
      setRepoField((f) => (f === 'ownerRepo' ? 'path' : 'ownerRepo'));
    } else if ((step === 'repo' || step === 'scan') && k.escape) {
      setStep(ORDER[stepIndex - 1]);
    }
  });

  const hints: Hint[] =
    step === 'result'
      ? [...(canSave ? ([['Enter', 'save']] as Hint[]) : []), ['r', locks.key ? 're-check key' : 're-enter key'], ['Esc', 'change org id']]
      : step === 'done'
        ? [['Enter', 'open the session list']]
        : step === 'checking'
          ? []
          : [
              ...(step === 'repo' ? ([['Tab', 'next field']] as Hint[]) : []),
              ['Enter', step === 'org' || step === 'key' ? 'continue' : 'save / skip'],
              ...(step === 'key' ? ([['Esc', 'change org id']] as Hint[]) : step === 'org' && fromSettings ? ([['Esc', 'back']] as Hint[]) : step !== 'org' ? ([['Esc', 'previous step']] as Hint[]) : []),
            ];

  return (
    <Box flexDirection="column" paddingX={1}>
      <Header subtitle={fromSettings ? 'setup' : 'welcome'} />

      {!fromSettings ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Let's get cou-ads-perf set up.</Text>
          <Text dimColor>Two required steps, two optional ones (*, Enter skips). Everything can be changed later in Settings (s).</Text>
          <Box marginTop={1}>
            <Text>
              {ORDER.map((id, i) => {
                const st = steps.find((x) => x.id === id)!;
                const current = i === progressIndex;
                const done = i < progressIndex;
                return (
                  <Text key={id} color={current ? 'cyan' : done ? 'green' : undefined} dimColor={!current && !done} bold={current}>
                    {i ? '   ' : ''}{done ? '✓' : current ? '▸' : '○'} {i + 1}. {st.label}{st.required ? '' : '*'}
                  </Text>
                );
              })}
            </Text>
          </Box>
        </Box>
      ) : null}

      {reason && (step === 'org' || step === 'key' || step === 'checking' || step === 'result') ? <Box marginTop={1}><Text color="yellow">{reason}</Text></Box> : null}

      {step === 'org' || step === 'key' || step === 'checking' || step === 'result' ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold>{step === 'org' ? 'Organization id' : 'Organization API key'}</Text>
          {step === 'org' ? (
            <Text dimColor>The `org_…` id of the Devin organization whose sessions this tool manages. A URL containing /organizations/&lt;id&gt; can be pasted as-is. Env {ENV_ORG_ID} overrides it.</Text>
          ) : (
            <Text dimColor>An org-scoped key: on the Devin API page create a Service User with an org role granting View sessions, Manage sessions and View automations (e.g. "Ads Galaxy Service User") and create a key for it. Stored only in {s.configPath} (mode 600). Env {ENV_API_KEY} overrides it.</Text>
          )}
        </Box>
      ) : null}

      {step === 'org' ? (
        <Box marginTop={1}>
          <Text color="cyan">org id › </Text>
          {locks.org ? (
            <Text>{orgId} <Text dimColor>(pinned by {ENV_ORG_ID} — Enter to continue)</Text></Text>
          ) : (
            <TextInput value={orgInput} onChange={setOrgInput} onSubmit={submitOrg} placeholder="org_… (Enter to continue)" />
          )}
        </Box>
      ) : null}

      {step === 'key' || step === 'checking' || step === 'result' ? <Text dimColor>org id: {orgId}</Text> : null}

      {step === 'key' && locks.key ? (
        <Box marginTop={1}>
          <Text color="cyan">key › </Text>
          <Text>{maskKey(existingKey)} <Text dimColor>(pinned by {envKeyName} — Enter to validate it against {orgId})</Text></Text>
        </Box>
      ) : null}

      {step === 'key' && !locks.key ? (
        <Box marginTop={1}>
          <Text color="cyan">key › </Text>
          <TextInput
            value={key}
            onChange={setKey}
            onSubmit={runChecks}
            mask="•"
            placeholder={existingKey ? `paste a new key, or Enter to keep ${maskKey(existingKey)} and validate it` : 'paste key, Enter to validate permissions'}
          />
        </Box>
      ) : null}

      {step === 'checking' ? (
        <Box marginTop={1}><Loading label="testing key permissions against api.devin.ai…" /></Box>
      ) : null}

      {step === 'result' ? (
        <Box marginTop={1} flexDirection="column">
          <Text>Permission check for key {maskKey(key.trim() || existingKey)}:</Text>
          <PermChecklist checks={checks} />
          <Box marginTop={1}>
            {canSave ? (
              <Text color={verdict.failedOptional.length ? 'yellow' : 'green'}>
                {verdict.failedOptional.length ? `Required checks passed; failed: ${verdict.failedOptional.join(', ')} — transcript features will be disabled.` : 'All checks passed.'} Press Enter to save.
              </Text>
            ) : (
              <Text color="red">Key is missing required access in {orgId} ({verdict.failedRequired.join(', ')}) — not saved. Grant View sessions + View automations, then press r to re-enter the key, or Esc to change the org id.</Text>
            )}
          </Box>
        </Box>
      ) : null}

      {step === 'repo' ? (
        <Box marginTop={1} flexDirection="column">
          <Text color="green">Key saved.</Text>
          <Text bold>Local checkout of the galaxy repo</Text>
          <Text dimColor>Deploy and Checkout run inside your local clone of the repo the fixes target. Map its GitHub `owner/repo` to the clone's path (the clone's origin must match). More repos can be mapped later in Settings.</Text>
          <Box>
            <Text color={repoField === 'ownerRepo' ? 'cyan' : undefined}>owner/repo › </Text>
            <TextInput value={repoName} focus={repoField === 'ownerRepo'} onChange={setRepoName} onSubmit={() => (repoName.trim() || repoPath.trim() ? setRepoField('path') : saveRepo())} placeholder="owner/galaxy (Enter to skip)" />
          </Box>
          <Box>
            <Text color={repoField === 'path' ? 'cyan' : undefined}>local path › </Text>
            <TextInput value={repoPath} focus={repoField === 'path'} onChange={setRepoPath} onSubmit={saveRepo} placeholder="/abs/path/to/galaxy" />
          </Box>
        </Box>
      ) : null}

      {step === 'scan' ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold>Performance Scan automation</Text>
          <Text dimColor>The automation that runs the performance scan and produces findings. Its row on the session list opens the latest scan run and its findings tab. Paste the id (auto-…) or the automation page URL; leave empty to skip.</Text>
          <Box>
            <Text color="cyan">scan automation › </Text>
            <TextInput value={scan} onChange={setScan} onSubmit={saveScan} placeholder="auto-… (Enter to skip)" />
          </Box>
        </Box>
      ) : null}

      {step === 'done' ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="green">You're all set.</Text>
          <Text>
            <Text dimColor>org </Text>{effectiveOrgId(s.config)}
            <Text dimColor>  ·  key </Text>{maskKey(effectiveApiKey(s.config))}
          </Text>
          <Text>
            <Text dimColor>repos </Text>{Object.entries(s.config.repos).map(([r, p]) => `${r} → ${p}`).join(', ') || <Text dimColor>none mapped</Text>}
            <Text dimColor>  ·  scan automation </Text>{s.config.scanAutomationId || <Text dimColor>not set</Text>}
          </Text>
          {!s.devinOnPath ? (
            <Box marginTop={1}>
              <Text color="yellow">devin CLI not found on PATH — Deploy needs it (install the Devin CLI and sign in; its login is separate from the API key).</Text>
            </Box>
          ) : null}
        </Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        <StatusLine />
        <KeyHints hints={hints} />
      </Box>
    </Box>
  );
}
