import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CONFIG, effectiveApiKey, effectiveOrgId, ENV_API_KEY, ENV_ORG_ID, envApiKeySource, envOrgIdSource, LEGACY_ENV_API_KEY, loadConfig, maskKey, normalizeAutomationId, normalizeOrgId, resolvePackageRoot, saveConfig } from '../src/config.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cap-cfg-'));

test('resolvePackageRoot finds the directory containing package.json', () => {
  const root = resolvePackageRoot();
  assert.ok(fs.existsSync(path.join(root, 'package.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name, 'cou-ads-perf');
  const nested = path.join(root, 'src', 'screens');
  assert.equal(resolvePackageRoot(nested), root);
});

test('saveConfig writes mode 600 and round-trips', () => {
  const file = path.join(tmp(), 'nested', 'config.json');
  saveConfig({ ...DEFAULT_CONFIG, apiKey: 'abc', tag: 'x', repos: { 'o/r': '/p' } }, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const loaded = loadConfig(file);
  assert.ok(loaded.exists);
  assert.equal(loaded.config.apiKey, 'abc');
  assert.equal(loaded.config.tag, 'x');
  assert.deepEqual(loaded.config.repos, { 'o/r': '/p' });
  assert.deepEqual(loaded.warnings, []);
});

test('loadConfig warns on permissive mode and tolerates missing/invalid files', () => {
  const dir = tmp();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ apiKey: 'k', launchMode: 'bogus' }), { mode: 0o644 });
  const loaded = loadConfig(file);
  assert.ok(loaded.warnings.some((w) => /mode 644/.test(w)));
  assert.ok(!('launchMode' in loaded.config), 'legacy launchMode key is dropped');
  assert.equal(loaded.config.messagesEnabled, true);

  const missing = loadConfig(path.join(dir, 'nope.json'));
  assert.equal(missing.exists, false);
  assert.equal(missing.config.tag, 'ads-performance-fix');

  fs.writeFileSync(file, '{not json');
  const bad = loadConfig(file);
  assert.ok(bad.warnings.some((w) => /could not parse/.test(w)));
});

test(`${ENV_API_KEY} (or the legacy ${LEGACY_ENV_API_KEY}) overrides the stored key`, () => {
  const cfg = { ...DEFAULT_CONFIG, apiKey: 'stored' };
  assert.equal(effectiveApiKey(cfg, {}), 'stored');
  assert.equal(effectiveApiKey(cfg, { [ENV_API_KEY]: ' env-key ' }), 'env-key');
  assert.equal(effectiveApiKey(cfg, { [LEGACY_ENV_API_KEY]: 'old-env' }), 'old-env');
  assert.equal(effectiveApiKey(cfg, { [ENV_API_KEY]: 'new', [LEGACY_ENV_API_KEY]: 'old-env' }), 'new', 'the new name wins');
  assert.equal(effectiveApiKey({ ...cfg, apiKey: '' }, {}), '');
  assert.equal(effectiveApiKey(cfg, { [ENV_API_KEY]: '  ' }), 'stored', 'a blank env value does not override');
  assert.equal(effectiveApiKey(cfg, { [ENV_API_KEY]: '  ', [LEGACY_ENV_API_KEY]: 'old-env' }), 'old-env');
});

test('envApiKeySource / envOrgIdSource name the pinning variable only for non-blank values', () => {
  assert.equal(envApiKeySource({}), null);
  assert.equal(envApiKeySource({ [ENV_API_KEY]: ' ' }), null);
  assert.equal(envApiKeySource({ [ENV_API_KEY]: ' ', [LEGACY_ENV_API_KEY]: 'k' }), LEGACY_ENV_API_KEY);
  assert.equal(envApiKeySource({ [ENV_API_KEY]: 'k', [LEGACY_ENV_API_KEY]: 'k2' }), ENV_API_KEY);
  assert.equal(envOrgIdSource({}), null);
  assert.equal(envOrgIdSource({ [ENV_ORG_ID]: '\t' }), null);
  assert.equal(envOrgIdSource({ [ENV_ORG_ID]: 'org_1' }), ENV_ORG_ID);
});

test(`${ENV_ORG_ID} overrides the stored org id; ids are trimmed and may be pasted as an organizations URL`, () => {
  const cfg = { ...DEFAULT_CONFIG, orgId: 'org_stored' };
  assert.equal(effectiveOrgId(cfg, {}), 'org_stored');
  assert.equal(effectiveOrgId(cfg, { [ENV_ORG_ID]: ' org_env ' }), 'org_env');
  assert.equal(effectiveOrgId({ ...cfg, orgId: '' }, {}), '');
  assert.equal(effectiveOrgId(cfg, { [ENV_ORG_ID]: ' ' }), 'org_stored', 'a blank env value does not override');
  assert.equal(normalizeOrgId('  org_69IXJFLrljx8zSAw '), 'org_69IXJFLrljx8zSAw');
  assert.equal(normalizeOrgId('https://app.devin.ai/organizations/org_69IXJFLrljx8zSAw/settings?x=1'), 'org_69IXJFLrljx8zSAw');
  assert.equal(normalizeOrgId('org_abc?tab=x'), 'org_abc');
  assert.equal(normalizeOrgId(''), '');
});

test('loadConfig defaults orgId to empty for files written before it existed and keeps a stored one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-cfg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, apiKey: 'k', tag: 't' }), { mode: 0o600 });
  assert.equal(loadConfig(file).config.orgId, '');
  saveConfig({ ...loadConfig(file).config, orgId: ' org_1 ' }, file);
  assert.equal(loadConfig(file).config.orgId, 'org_1');
});

test('maskKey shows only the last four characters', () => {
  assert.equal(maskKey('cog_abcdefgh1234'), '••••1234');
  assert.equal(maskKey('ab'), '••••');
  assert.equal(maskKey(''), '(not set)');
});

test('loadConfig fills the scan automation id for files written before it existed and drops legacy keys (deployPlaybookId, reposRoot, remediationAutomationId)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-cfg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, apiKey: 'k', tag: 't', reposRoot: '/old/root', repos: { 'a/b': '/x' }, devinExtraArgs: '', messagesEnabled: true, deployPlaybookId: 'pb-x', remediationAutomationId: 'auto-r' }), { mode: 0o600 });
  const { config, warnings } = loadConfig(file);
  assert.deepEqual(warnings, []);
  assert.equal(config.scanAutomationId, '');
  assert.deepEqual(config.repos, { 'a/b': '/x' }, 'explicit mappings survive');
  for (const k of ['deployPlaybookId', 'reposRoot', 'remediationAutomationId']) assert.equal(k in config, false, `${k} dropped`);
  saveConfig({ ...config, scanAutomationId: '1' }, file);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const k of ['deployPlaybookId', 'reposRoot', 'remediationAutomationId']) assert.equal(k in raw, false, `${k} not written back`);
  assert.equal(loadConfig(file).config.scanAutomationId, 'auto-1', 'ids stored without the prefix are normalized on load');
});

test('normalizeAutomationId: prepends auto- unless present, trims, accepts the automation page URL', () => {
  assert.equal(normalizeAutomationId('c28010aa370a48b4929d56304f2c70aa'), 'auto-c28010aa370a48b4929d56304f2c70aa');
  assert.equal(normalizeAutomationId('auto-c28010aa370a48b4929d56304f2c70aa'), 'auto-c28010aa370a48b4929d56304f2c70aa');
  assert.equal(normalizeAutomationId('  auto-abc  '), 'auto-abc');
  assert.equal(normalizeAutomationId('  abc\n'), 'auto-abc');
  assert.equal(normalizeAutomationId('https://app.devin.ai/automations/c28010aa370a48b4929d56304f2c70aa'), 'auto-c28010aa370a48b4929d56304f2c70aa');
  assert.equal(normalizeAutomationId('https://app.devin.ai/automations/auto-abc?tab=runs'), 'auto-abc');
  assert.equal(normalizeAutomationId('https://app.devin.ai/automations/abc/'), 'auto-abc', 'trailing slash');
  assert.equal(normalizeAutomationId('https://app.devin.ai/automations/abc/runs/123'), 'auto-abc', 'sub-page URL');
  assert.equal(normalizeAutomationId(''), '');
  assert.equal(normalizeAutomationId('   '), '', 'clearing the field stays cleared');
});
