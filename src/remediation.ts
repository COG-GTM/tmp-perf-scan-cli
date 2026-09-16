import { parsePrUrl } from './git.js';
import type { Message, PullRequest, Session } from './types.js';

/**
 * ADS-PERF-RECORD v1 — the machine-readable remediation record every
 * "ads-performance-fix" session publishes (structured_output, a fenced chat
 * message, and the tail of the PR description). Older sessions carry none of
 * this, so every reader here degrades: structured_output → fenced message →
 * dispatch prompt → tags/title.
 */
export const RECORD_VERSION = 1;
export const RECORD_OPEN = 'ADS-PERF-RECORD v1';
export const RECORD_CLOSE = 'END ADS-PERF-RECORD';

export type Severity = 'critical' | 'high' | 'medium' | 'low';
export type RecordStatus = 'pr_opened' | 'blocked' | 'not_applicable';
export type RecordSource = 'structured_output' | 'message' | 'prompt';

export interface RemediationRecord {
  record_version: 1;
  finding_id: string;
  scan_id: string;
  repo: string;
  severity: Severity;
  category: string | null;
  title: string;
  issue: string;
  suggested_improvement: string;
  additional_context: string;
  files: string[];
  status: RecordStatus;
  pr_url: string | null;
  blocked_reason: string | null;
}

/** The descriptive half of a record — also recoverable from the dispatch prompt of sessions that never published one. */
export type Finding = Pick<RemediationRecord, 'finding_id' | 'scan_id' | 'repo' | 'severity' | 'category' | 'title' | 'issue' | 'suggested_improvement' | 'additional_context' | 'files'>;

/** What the TUI shows for a session: full record when available, otherwise whatever the tags/title/prompt reveal. */
export interface Remediation {
  finding_id: string | null;
  scan_id: string | null;
  severity: Severity | null;
  repo: string | null;
  /** Finding description, from the record or reconstructed from the dispatch prompt. */
  finding: Finding | null;
  /** Full published record (has status / pr_url); null for legacy sessions. */
  record: RemediationRecord | null;
  /** Where `finding` came from; null when only tags/title were available. */
  source: RecordSource | null;
}

const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low'];
const STATUSES: readonly RecordStatus[] = ['pr_opened', 'blocked', 'not_applicable'];

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
/** Nullable record keys are still required: an explicit null is a value, an omitted key is not. */
const strOrNull = (v: unknown): string | null | undefined => (v === null || typeof v === 'string' ? v : undefined);

export function parseSeverity(v: unknown): Severity | null {
  const s = str(v)?.trim().toLowerCase();
  return s && (SEVERITIES as readonly string[]).includes(s) ? (s as Severity) : null;
}

/** Strict parse of a structured_output-shaped object. Returns null unless every required field is present and well-typed. */
export function parseRecord(value: unknown): RemediationRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  if (o.record_version !== RECORD_VERSION) return null;
  const finding_id = str(o.finding_id);
  const scan_id = str(o.scan_id);
  const repo = str(o.repo);
  const severity = parseSeverity(o.severity);
  const title = str(o.title);
  const issue = str(o.issue);
  const suggested_improvement = str(o.suggested_improvement);
  const additional_context = str(o.additional_context);
  const status = str(o.status);
  const category = strOrNull(o.category);
  const pr_url = strOrNull(o.pr_url);
  const blocked_reason = strOrNull(o.blocked_reason);
  // identifiers and the two core descriptions must have content; additional_context only has to be a string
  if (!finding_id || !scan_id || !repo || !severity || !title || !issue || !suggested_improvement || additional_context === null) return null;
  if (!status || !(STATUSES as readonly string[]).includes(status)) return null;
  if (category === undefined || pr_url === undefined || blocked_reason === undefined) return null;
  if (!Array.isArray(o.files) || !o.files.every((f): f is string => typeof f === 'string')) return null;
  const files: string[] = o.files;
  return {
    record_version: 1,
    finding_id,
    scan_id,
    repo,
    severity,
    category,
    title,
    issue,
    suggested_improvement,
    additional_context,
    files,
    status: status as RecordStatus,
    pr_url,
    blocked_reason,
  };
}

/** Removes one optional markdown code fence wrapping the JSON; fences inside string values are left alone. */
function stripOuterFence(body: string): string {
  return body
    .trim()
    .replace(/^```[\w-]*[ \t]*\r?\n?/, '')
    .replace(/\r?\n?```\s*$/, '')
    .trim();
}

/**
 * Extracts the last valid ADS-PERF-RECORD block from a text (chat message or PR body).
 * For each opening marker (newest first) every following closing marker is tried in
 * turn, so a delimiter quoted inside a JSON string, or a stray one elsewhere, never
 * hides a valid block.
 */
export function parseRecordBlock(text: string | null | undefined): RemediationRecord | null {
  if (!text) return null;
  for (let open = text.lastIndexOf(RECORD_OPEN); open >= 0; open = open === 0 ? -1 : text.lastIndexOf(RECORD_OPEN, open - 1)) {
    const bodyStart = open + RECORD_OPEN.length;
    for (let close = text.indexOf(RECORD_CLOSE, bodyStart); close >= 0; close = text.indexOf(RECORD_CLOSE, close + RECORD_CLOSE.length)) {
      try {
        const rec = parseRecord(JSON.parse(stripOuterFence(text.slice(bodyStart, close))));
        if (rec) return rec;
      } catch {
        /* try the next closing marker, then an earlier block */
      }
    }
  }
  return null;
}

/** Newest valid record posted by Devin in the transcript. */
export function recordFromMessages(messages: Message[] | null | undefined): RemediationRecord | null {
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.source === 'user') continue;
    const rec = parseRecordBlock(m.message);
    if (rec) return rec;
  }
  return null;
}

const PROMPT_HEAD = /Remediate performance finding\s+(sfind-[a-f0-9]+)\s+\((critical|high|medium|low)\)\s+from code scan\s+(scan-[a-f0-9]+)\s+in\s+([\w.-]+\/[\w.-]+)/i;

const PROMPT_LABELS = 'Finding title|Category|Files?|Problem|Recommendation';

/** A labeled section runs until a blank line, the next known label, or the end of the prompt. */
function promptSection(text: string, label: RegExp): string | null {
  const end = `(?=\\n\\s*\\n|\\n(?:${PROMPT_LABELS})[^\\n]*?:|(?![\\s\\S]))`;
  const m = new RegExp(`^${label.source}[^\\n]*?:\\s*([\\s\\S]*?)${end}`, 'im').exec(text);
  return m ? m[1].trim() : null;
}

/**
 * Reconstructs a partial record from the dispatch prompt (first user message).
 * Works for both the native code-scan prompt and the dispatcher's child prompt,
 * which share the same opening sentence and Problem/Recommendation sections.
 */
export function findingFromPrompt(messages: Message[] | null | undefined): Finding | null {
  const first = messages?.find((m) => m.source === 'user' && PROMPT_HEAD.test(m.message || ''));
  if (!first) return null;
  const text = first.message;
  const head = PROMPT_HEAD.exec(text)!;
  const files = promptSection(text, /Files?/) ?? '';
  const issue = promptSection(text, /Problem/) ?? '';
  const fix = promptSection(text, /Recommendation/) ?? '';
  const category = promptSection(text, /Category/);
  return {
    finding_id: head[1],
    scan_id: head[3],
    repo: head[4].replace(/[.,;:]+$/, ''),
    severity: head[2].toLowerCase() as Severity,
    category: category && category.toLowerCase() !== 'null' ? category : null,
    title: promptSection(text, /Finding title/) ?? '',
    issue,
    suggested_improvement: fix,
    additional_context: '',
    files: files ? files.split(/[,\n]/).map((f) => f.trim().replace(/\s*\(.*$/, '')).filter(Boolean) : [],
  };
}

const TAG_PREFIXES = { finding: 'finding:', scan: 'scan:', severity: 'severity:' } as const;

export function tagValue(tags: string[] | null | undefined, prefix: string): string | null {
  const t = tags?.find((x) => x.startsWith(prefix));
  return t ? t.slice(prefix.length) || null : null;
}

/** Tag a fix carries once its issue has been marked complete; it replaces the remediation tag. */
export const COMPLETED_TAG = 'completed-perf-fix';

/** How an issue leaves the list: `delete` drops the remediation tag, `complete` swaps it for {@link COMPLETED_TAG}. */
export type Resolution = 'delete' | 'complete';

/** The tags a session should carry after `resolution`; `tag` is the remediation tag the list is built from. */
export function resolvedTags(tags: string[] | null | undefined, tag: string, resolution: Resolution): string[] {
  const kept = (tags ?? []).filter((t) => t !== tag && t !== COMPLETED_TAG);
  return resolution === 'complete' ? [...kept, COMPLETED_TAG] : kept;
}

/** Legacy titles end in "(HIGH)" etc. */
export function severityFromTitle(title: string | null | undefined): Severity | null {
  const m = /\((critical|high|medium|low)\)\s*$/i.exec(title || '');
  return m ? parseSeverity(m[1]) : null;
}

/**
 * Merges every available signal for a session. `messages` is optional: when the
 * caller has the transcript, fenced-message and prompt fallbacks kick in.
 */
export function remediationOf(session: Session, messages?: Message[] | null): Remediation {
  const structured = parseRecord(session.structured_output);
  const fromMsg = structured ? null : recordFromMessages(messages);
  const record = structured ?? fromMsg;
  const finding: Finding | null = record ?? findingFromPrompt(messages);
  const source: RecordSource | null = structured ? 'structured_output' : fromMsg ? 'message' : finding ? 'prompt' : null;
  return {
    finding_id: finding?.finding_id ?? tagValue(session.tags, TAG_PREFIXES.finding),
    scan_id: finding?.scan_id ?? tagValue(session.tags, TAG_PREFIXES.scan),
    severity: finding?.severity ?? parseSeverity(tagValue(session.tags, TAG_PREFIXES.severity)) ?? severityFromTitle(session.title),
    repo: finding?.repo ?? null,
    finding,
    record,
    source,
  };
}

/**
 * The PR to act on. The API's pull_requests list is authoritative; the record's
 * pr_url is only used when the API has not (yet) attached the PR to the session.
 */
export function primaryPr(session: Session, record?: RemediationRecord | null): PullRequest | null {
  const api = session.pull_requests?.[0];
  if (api?.pr_url) return api;
  if (record?.status === 'pr_opened' && record.pr_url && parsePrUrl(record.pr_url)) return { pr_url: record.pr_url, pr_state: 'open' };
  return null;
}

/**
 * True when the session has an actionable PR (from the API, or a validated `pr_opened` record).
 * Pass the transcript when it is already loaded so records published only in a message count too.
 */
export function hasPr(session: Session, messages?: Message[] | null): boolean {
  return primaryPr(session, remediationOf(session, messages).record) !== null;
}

export function fmtSeverity(sev: Severity | null): string {
  switch (sev) {
    case 'critical':
      return 'CRIT';
    case 'high':
      return 'HIGH';
    case 'medium':
      return 'MED';
    case 'low':
      return 'LOW';
    default:
      return '—';
  }
}

export function severityColor(sev: Severity | null): 'red' | 'yellow' | 'blue' | undefined {
  switch (sev) {
    case 'critical':
      return 'red';
    case 'high':
      return 'yellow';
    case 'medium':
      return 'blue';
    default:
      return undefined;
  }
}
