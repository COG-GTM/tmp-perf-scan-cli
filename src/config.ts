import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from './types.js';

export const ENV_API_KEY = 'DEVIN_API_KEY';
/** Older name for the same override, still honoured. */
export const LEGACY_ENV_API_KEY = 'DEVIN_ENTERPRISE_API_KEY';
export const ENV_ORG_ID = 'DEVIN_ORG_ID';
export const CONFIG_DIR_NAME = '.cou-ads-perf';

export const DEFAULT_CONFIG: Config = {
  version: 1,
  apiKey: '',
  orgId: '',
  tag: 'ads-performance-fix',
  repos: {},
  devinExtraArgs: '',
  messagesEnabled: true,
  scanAutomationId: '',
};

/** Fields older config files may still carry; dropped on load and never written back. */
const LEGACY_KEYS = ['launchMode', 'deployPlaybookId', 'reposRoot', 'remediationAutomationId'] as const;

export function resolvePackageRoot(from: string = fileURLToPath(import.meta.url)): string {
  let dir = fs.statSync(from).isDirectory() ? from : path.dirname(from);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`package.json not found above ${from}`);
    dir = parent;
  }
}

export function configDir(): string {
  return path.join(resolvePackageRoot(), CONFIG_DIR_NAME);
}

export function defaultConfigPath(): string {
  return path.join(configDir(), 'config.json');
}

export function playbooksPath(): string {
  return path.join(configDir(), 'playbooks.json');
}

/**
 * Automation ids are `auto-<hex>`; the webapp URL and the Settings page of
 * app.devin.ai show only the hex part, so accept either form.
 */
export function normalizeAutomationId(input: string): string {
  const v = input.trim().replace(/^.*\/automations\//, '').replace(/[/?#].*$/, '');
  if (!v) return '';
  return v.startsWith('auto-') ? v : `auto-${v}`;
}

/** Organization ids look like `org_…`; also accepts an app.devin.ai URL containing `/organizations/<id>`. */
export function normalizeOrgId(input: string): string {
  const v = input.trim();
  const m = /\/organizations\/([^/?#\s]+)/.exec(v);
  return m ? m[1] : v.replace(/[/?#].*$/, '');
}

export interface LoadedConfig {
  config: Config;
  path: string;
  exists: boolean;
  warnings: string[];
}

export function loadConfig(configPath: string = defaultConfigPath()): LoadedConfig {
  const warnings: string[] = [];
  if (!fs.existsSync(configPath)) {
    return { config: { ...DEFAULT_CONFIG, repos: {} }, path: configPath, exists: false, warnings };
  }
  const mode = fs.statSync(configPath).mode & 0o777;
  if (mode & 0o077) warnings.push(`${configPath} is mode ${mode.toString(8)}; expected 600 (contains your API key)`);
  let raw: Partial<Config> & Partial<Record<(typeof LEGACY_KEYS)[number], unknown>> = {};
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    warnings.push(`could not parse ${configPath}: ${(e as Error).message}; using defaults`);
  }
  const known: Partial<Config> = { ...raw };
  for (const k of LEGACY_KEYS) delete (known as Record<string, unknown>)[k];
  const config: Config = {
    ...DEFAULT_CONFIG,
    ...known,
    version: 1,
    orgId: normalizeOrgId(typeof raw.orgId === 'string' ? raw.orgId : ''),
    repos: { ...(raw.repos || {}) },
    messagesEnabled: raw.messagesEnabled !== false,
    scanAutomationId: normalizeAutomationId(typeof raw.scanAutomationId === 'string' ? raw.scanAutomationId : ''),
  };
  return { config, path: configPath, exists: true, warnings };
}

export function saveConfig(config: Config, configPath: string = defaultConfigPath()): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, configPath);
}

function envValue(env: NodeJS.ProcessEnv, name: string): string {
  return (env[name] ?? '').trim();
}

/** Name of the env var pinning the API key, or null when none is set (blank values don't count). */
export function envApiKeySource(env: NodeJS.ProcessEnv = process.env): string | null {
  if (envValue(env, ENV_API_KEY)) return ENV_API_KEY;
  if (envValue(env, LEGACY_ENV_API_KEY)) return LEGACY_ENV_API_KEY;
  return null;
}

export function envOrgIdSource(env: NodeJS.ProcessEnv = process.env): string | null {
  return envValue(env, ENV_ORG_ID) ? ENV_ORG_ID : null;
}

export function effectiveApiKey(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  const source = envApiKeySource(env);
  return source ? envValue(env, source) : (config.apiKey || '').trim();
}

export function effectiveOrgId(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  return normalizeOrgId(envOrgIdSource(env) ? envValue(env, ENV_ORG_ID) : config.orgId || '');
}

export function maskKey(key: string): string {
  if (!key) return '(not set)';
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`;
}
