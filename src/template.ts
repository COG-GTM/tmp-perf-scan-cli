import { fmtAcu, fmtDate } from './format.js';
import { parsePrUrl } from './git.js';
import { primaryPr, remediationOf } from './remediation.js';
import type { Message, Session } from './types.js';

export const MESSAGES_MAX_CHARS = 20_000;

/** Vars that may need the transcript (fenced record / dispatch prompt) when structured_output is empty. */
export const FINDING_VARS = [
  'finding_id', 'scan_id', 'severity', 'finding_title', 'issue', 'suggested_improvement', 'additional_context', 'files', 'record_status', 'record_json',
] as const;

export const TEMPLATE_VARS = [
  'session_id', 'session_url', 'title', 'status', 'status_detail', 'tag', 'created_at', 'acus',
  'pr_url', 'pr_number', 'pr_state', 'repo', 'repo_path', ...FINDING_VARS, 'messages',
] as const;

export type TemplateVar = (typeof TEMPLATE_VARS)[number];

export interface TemplateContext {
  tag: string;
  repoPath: string | null;
  fetchMessages?: () => Promise<Message[]>;
  /** Transcript, when already loaded; enables the record fallbacks without a fetch. */
  messages?: Message[] | null;
}

export function buildVars(session: Session, ctx: TemplateContext): Record<Exclude<TemplateVar, 'messages'>, string> {
  const rem = remediationOf(session, ctx.messages);
  const pr = primaryPr(session, rem.record);
  const parsed = pr ? parsePrUrl(pr.pr_url) : null;
  const f = rem.finding;
  return {
    session_id: session.session_id,
    session_url: session.url || `https://app.devin.ai/sessions/${session.session_id}`,
    title: session.title || '',
    status: session.status || '',
    status_detail: session.status_detail || '',
    tag: ctx.tag,
    created_at: fmtDate(session.created_at),
    acus: fmtAcu(session.acus_consumed),
    pr_url: pr?.pr_url || '',
    pr_number: parsed ? String(parsed.number) : '',
    pr_state: pr?.pr_state || '',
    repo: parsed ? `${parsed.owner}/${parsed.repo}` : rem.repo || '',
    repo_path: ctx.repoPath || '',
    finding_id: rem.finding_id || '',
    scan_id: rem.scan_id || '',
    severity: rem.severity || '',
    finding_title: f?.title || '',
    issue: f?.issue || '',
    suggested_improvement: f?.suggested_improvement || '',
    additional_context: f?.additional_context || '',
    files: f?.files.join(', ') || '',
    record_status: rem.record?.status || '',
    record_json: rem.record ? JSON.stringify(rem.record, null, 2) : '',
  };
}

export function renderMessages(messages: Message[], max: number = MESSAGES_MAX_CHARS): string {
  const lines = messages.map((m) => `[${m.source || '?'} @ ${fmtDate(m.created_at)}] ${m.message ?? ''}`);
  const text = lines.join('\n');
  return text.length > max ? text.slice(0, max) + '\n…[truncated]' : text;
}

export function usesVar(template: string, name: string): boolean {
  return new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`).test(template);
}

export interface Rendered {
  text: string;
  missing: string[];
}

export function renderTemplateSync(template: string, vars: Record<string, string>): Rendered {
  const missing = new Set<string>();
  const text = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (whole, name: string) => {
    if (!(name in vars)) {
      missing.add(name);
      return whole;
    }
    const v = vars[name];
    if (!v) missing.add(name);
    return v;
  });
  return { text, missing: [...missing] };
}

export async function renderTemplate(template: string, session: Session, ctx: TemplateContext): Promise<Rendered> {
  const wantsMessages = usesVar(template, 'messages');
  const wantsFinding = FINDING_VARS.some((v) => usesVar(template, v)) && !remediationOf(session).record;
  let messages = ctx.messages ?? null;
  let fetchError: string | null = null;
  if ((wantsMessages || wantsFinding) && !messages && ctx.fetchMessages) {
    try {
      messages = await ctx.fetchMessages();
    } catch (e) {
      fetchError = (e as Error).message;
    }
  }
  const vars: Record<string, string> = { ...buildVars(session, { ...ctx, messages }) };
  if (wantsMessages) vars.messages = fetchError ? `(failed to fetch transcript: ${fetchError})` : messages ? renderMessages(messages) : '';
  return renderTemplateSync(template, vars);
}
