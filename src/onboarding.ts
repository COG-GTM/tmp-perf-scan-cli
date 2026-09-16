import { effectiveApiKey, effectiveOrgId, envApiKeySource, envOrgIdSource } from './config.js';
import type { Config, PermCheck } from './types.js';

export type OnboardingStepId = 'org' | 'key' | 'repo' | 'scan';

export interface OnboardingStep {
  id: OnboardingStepId;
  label: string;
  required: boolean;
  done: boolean;
}

export interface OnboardingEnv {
  env?: NodeJS.ProcessEnv;
}

/** The wizard's steps in order, with what the current config already covers. */
export function onboardingSteps(config: Config, { env = process.env }: OnboardingEnv = {}): OnboardingStep[] {
  return [
    { id: 'org', label: 'Organization id', required: true, done: effectiveOrgId(config, env).length > 0 },
    { id: 'key', label: 'API key', required: true, done: effectiveApiKey(config, env).length > 0 },
    { id: 'repo', label: 'Repo mapping', required: false, done: Object.values(config.repos).some((p) => p.trim().length > 0) },
    { id: 'scan', label: 'Scan automation', required: false, done: config.scanAutomationId.trim().length > 0 },
  ];
}

/** True when a required step is still missing, i.e. the TUI cannot talk to the API yet. */
export function setupNeeded(config: Config, opts?: OnboardingEnv): boolean {
  return onboardingSteps(config, opts).some((s) => s.required && !s.done);
}

/** Where the wizard should start: the first incomplete step (required first), else the first optional one left. */
export function firstIncompleteStep(steps: OnboardingStep[]): OnboardingStepId {
  return (steps.find((s) => s.required && !s.done) ?? steps.find((s) => !s.done) ?? steps[0]).id;
}

/** Checks a key must pass to be saved: without these the list itself is broken. `messages` only disables the transcript features. */
export const REQUIRED_CHECKS: ReadonlyArray<PermCheck['id']> = ['list', 'tagFilter', 'automations'];

export interface KeyVerdict {
  canSave: boolean;
  /** Labels of required checks that failed (empty when `canSave`). */
  failedRequired: string[];
  /** Labels of optional checks that failed; the key still saves with those features disabled. */
  failedOptional: string[];
}

export function keyVerdict(checks: PermCheck[]): KeyVerdict {
  if (!checks.length) return { canSave: false, failedRequired: [], failedOptional: [] };
  const failed = checks.filter((c) => !c.ok);
  const failedRequired = failed.filter((c) => REQUIRED_CHECKS.includes(c.id)).map((c) => c.label);
  const failedOptional = failed.filter((c) => !REQUIRED_CHECKS.includes(c.id)).map((c) => c.label);
  return { canSave: failedRequired.length === 0, failedRequired, failedOptional };
}

/** Which credentials the environment pins (the wizard shows those read-only: saving a different value would have no effect). */
export function envLocks(env: NodeJS.ProcessEnv = process.env): { org: boolean; key: boolean } {
  return {
    org: envOrgIdSource(env) !== null,
    key: envApiKeySource(env) !== null,
  };
}

const DEFINITIVE_STATUSES = new Set([401, 403, 404]);

/**
 * Whether transcript features should be on after a permission check. Only a definitive
 * denial (401/403/404) turns them off; a transient failure (network, 5xx, 429) or a
 * skipped probe keeps the current setting.
 */
export function messagesEnabledAfter(checks: PermCheck[], current: boolean): boolean {
  const c = checks.find((x) => x.id === 'messages');
  if (!c || c.skipped) return current;
  if (c.ok) return true;
  return c.httpStatus !== null && DEFINITIVE_STATUSES.has(c.httpStatus) ? false : current;
}

/** One-line explanation for the Setup screen, e.g. "Missing: organization id, API key". */
export function setupReason(steps: OnboardingStep[]): string | undefined {
  const missing = steps.filter((s) => s.required && !s.done).map((s) => s.label.replace(/^[A-Z][a-z]/, (c) => c.toLowerCase()));
  return missing.length ? `Missing: ${missing.join(', ')}.` : undefined;
}
