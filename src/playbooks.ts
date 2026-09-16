import fs from 'node:fs';
import path from 'node:path';
import { playbooksPath } from './config.js';
import type { Playbook, PlaybooksFile } from './types.js';

/** The built-in deploy playbook; `r` in Settings restores it. */
export const DEFAULT_DEPLOY_PLAYBOOK: Pick<Playbook, 'name' | 'prompt'> = {
  name: 'Resume cloud fix locally',
  prompt:
    'Continue Devin cloud session {{session_url}} locally in {{repo_path}} ({{repo}}). Its PR branch ({{pr_url}}, {{pr_state}}) should already be checked out here.\n\nFinding {{finding_id}} ({{severity}}, scan {{scan_id}}): {{finding_title}}\nIssue: {{issue}}\nSuggested improvement: {{suggested_improvement}}\nAdditional context: {{additional_context}}\nFiles: {{files}}\nCloud record status: {{record_status}}\n\nReview the branch diff against the finding, fix anything incomplete or incorrect, keep the change minimal and behavior-preserving, and run the relevant tests and lint for touched files. Do not push. Finish with a short summary of what you changed and what is left, so the work can be handed back to the cloud with /handoff.',
};

function now(): string {
  return new Date().toISOString();
}

export function defaultPlaybooks(): PlaybooksFile {
  return { version: 2, deploy: { ...DEFAULT_DEPLOY_PLAYBOOK, updatedAt: now() } };
}

export function isDefaultPlaybook(pb: Pick<Playbook, 'name' | 'prompt'>): boolean {
  return pb.name === DEFAULT_DEPLOY_PLAYBOOK.name && pb.prompt === DEFAULT_DEPLOY_PLAYBOOK.prompt;
}

type LegacyPlaybook = Partial<Pick<Playbook, 'name' | 'prompt' | 'updatedAt'>>;

function isPlaybook(v: unknown): v is Pick<Playbook, 'name' | 'prompt'> & Partial<Playbook> {
  return !!v && typeof v === 'object' && typeof (v as LegacyPlaybook).name === 'string' && typeof (v as LegacyPlaybook).prompt === 'string';
}

/**
 * Collapses a v1 file (a list of playbooks) to the one Deploy runs: the entry
 * named like the default, else the first entry, else the default itself.
 */
export function migrateLegacy(raw: unknown): PlaybooksFile {
  const list = Array.isArray((raw as { playbooks?: unknown }).playbooks) ? ((raw as { playbooks: unknown[] }).playbooks).filter(isPlaybook) : [];
  const pick = list.find((p) => p.name === DEFAULT_DEPLOY_PLAYBOOK.name) ?? list[0];
  if (!pick) return defaultPlaybooks();
  return { version: 2, deploy: { name: pick.name, prompt: pick.prompt, updatedAt: pick.updatedAt ?? now() } };
}

export function loadPlaybooks(file: string = playbooksPath()): PlaybooksFile {
  if (!fs.existsSync(file)) {
    const data = defaultPlaybooks();
    savePlaybooks(data, file);
    return data;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PlaybooksFile>;
    if (raw.version === 2 && isPlaybook(raw.deploy)) {
      return { version: 2, deploy: { name: raw.deploy.name, prompt: raw.deploy.prompt, updatedAt: raw.deploy.updatedAt ?? now() } };
    }
    const migrated = migrateLegacy(raw);
    savePlaybooks(migrated, file);
    return migrated;
  } catch {
    return defaultPlaybooks();
  }
}

export function savePlaybooks(data: PlaybooksFile, file: string = playbooksPath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function updateDeployPlaybook(data: PlaybooksFile, patch: Partial<Pick<Playbook, 'name' | 'prompt'>>): PlaybooksFile {
  return { version: 2, deploy: { ...data.deploy, ...patch, updatedAt: now() } };
}
