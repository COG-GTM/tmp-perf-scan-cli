import fs from 'node:fs';
import path from 'node:path';
import { ApiError, automationPageUrl, DevinApi } from './api/devin.js';
import { effectiveApiKey, effectiveOrgId, resolvePackageRoot, saveConfig } from './config.js';
import { savePlaybooks } from './playbooks.js';
import { resolvedTags, type Resolution } from './remediation.js';
import { getState, setState } from './store.js';
import type { Automation, AutomationInfo, AutomationRole, Config, Message, PlaybooksFile, Session } from './types.js';

export function createApi(key?: string, orgId?: string): DevinApi {
  const s = getState();
  return new DevinApi(key ?? effectiveApiKey(s.config), orgId ?? effectiveOrgId(s.config));
}

/** Both the key and the org id it belongs to are needed before any API call. */
export function hasApiKey(): boolean {
  const c = getState().config;
  return effectiveApiKey(c).length > 0 && effectiveOrgId(c).length > 0;
}

/** Statuses the API reports while a cloud session is live (as opposed to suspended/expired). */
const WORKING = new Set(['working', 'running', 'new', 'claimed', 'resuming', 'resumed']);
/**
 * `status_detail` values under which a live session sits idle: `running` +
 * `waiting_for_user` is Devin parked at "Awaiting instructions", not working.
 */
const IDLE_DETAILS = new Set(['waiting_for_user', 'waiting_for_approval', 'awaiting_instructions', 'blocked', 'finished', 'inactivity', 'user_request']);

type Liveness = Pick<Session, 'status'> & Partial<Pick<Session, 'status_detail'>>;

function isLive(session: Liveness): boolean {
  return WORKING.has((session.status || '').toLowerCase());
}

function isIdleDetail(detail: string | null | undefined): boolean {
  const d = (detail || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return IDLE_DETAILS.has(d) || /^(waiting|awaiting|blocked)(_|$)/.test(d);
}

/** Devin is actively doing something in the cloud: a live status whose detail does not say it is waiting. */
export function isWorking(session: Liveness): boolean {
  return isLive(session) && !isIdleDetail(session.status_detail);
}

/** A live session that is idle: awaiting instructions, approval, or unblocking. */
export function isAwaiting(session: Liveness): boolean {
  return isLive(session) && isIdleDetail(session.status_detail);
}

/** `--mock` state that outlives a reload: sessions we "continued" and when they settle back down. */
const mockOverrides = new Map<string, { status: string; settleAt: number }>();
const MOCK_WORK_MS = 12_000;
/** `--mock` tags rewritten by delete/complete, so the session stays gone across reloads like it would in the cloud. */
const mockTags = new Map<string, string[]>();

function mockSessions(): Session[] {
  const file = path.join(resolvePackageRoot(), 'fixtures', 'sessions.json');
  const sessions = JSON.parse(fs.readFileSync(file, 'utf8')) as Session[];
  const now = Date.now();
  return sessions.map((raw) => {
    const tags = mockTags.get(raw.session_id);
    const s = tags ? { ...raw, tags } : raw;
    const o = mockOverrides.get(s.session_id);
    if (!o) return s;
    if (now >= o.settleAt) {
      mockOverrides.delete(s.session_id);
      return { ...s, status: 'suspended', status_detail: 'mock: finished the follow-up' };
    }
    return { ...s, status: o.status, status_detail: 'mock: working on your follow-up' };
  });
}

export function mockMessages(sessionId: string): Message[] {
  const now = Math.floor(Date.now() / 1000);
  return [
    { event_id: 'evt-1', source: 'user', message: `Remediate a performance finding in COG-GTM/metamask-mobile (mock session ${sessionId.slice(0, 8)}).`, created_at: now - 600, username: 'Devin Bot', user_id: 'devin-bot', origin: 'automation' },
    { event_id: 'evt-2', source: 'devin', message: 'Opened PR https://github.com/COG-GTM/metamask-mobile/pull/4242 with the fix. Waiting for review.', created_at: now - 300, username: null, user_id: null, origin: null },
  ];
}

/** Bumped whenever a session's transcript is invalidated, so an in-flight fetch from before can't restore it. */
const transcriptGeneration = new Map<string, number>();

function bumpTranscript(sessionId: string): void {
  transcriptGeneration.set(sessionId, (transcriptGeneration.get(sessionId) ?? 0) + 1);
}

function invalidateTranscript(sessionId: string): void {
  bumpTranscript(sessionId);
  setState((cur) => {
    const { [sessionId]: _stale, ...messages } = cur.messages;
    return { messages };
  });
}

/** A cached transcript is stale once the cloud session moved on: it was updated, or it stopped working. */
function transcriptStale(prev: Session | undefined, next: Session): boolean {
  if (!prev) return true;
  return prev.updated_at !== next.updated_at || (isWorking(prev) && !isWorking(next));
}

/**
 * Cached transcripts to carry across a reload: those whose session is unchanged
 * since they were fetched. A transcript-only PR (legacy sessions) keeps its
 * place in the with-PR list that way; a changed session refetches on open.
 */
function retainTranscripts(cur: { sessions: Session[]; messages: Record<string, Message[]> }, next: Session[]): Record<string, Message[]> {
  const prevById = new Map(cur.sessions.map((x) => [x.session_id, x]));
  const nextById = new Map(next.map((x) => [x.session_id, x]));
  const messages: Record<string, Message[]> = {};
  for (const [id, m] of Object.entries(cur.messages)) {
    const after = nextById.get(id);
    if (after && !transcriptStale(prevById.get(id), after)) messages[id] = m;
    else bumpTranscript(id);
  }
  return messages;
}

let loadGeneration = 0;
/** Newest request whose data landed in the store; older responses arriving later are discarded. */
let committedGeneration = 0;
/** Generation of the foreground load that owns `loading`; quiet polls never take it over. */
let foregroundGeneration = 0;

/**
 * After a local mutation of session state (e.g. the cloud POST marked a session
 * working), any list response already in flight predates it and must not land.
 */
function supersedeInflightLoads(): void {
  committedGeneration = loadGeneration;
}

/**
 * Reloads the tagged sessions. `quiet` is the background poll used while cloud
 * sessions are working: no loading flash, unchanged transcripts kept, errors ignored.
 * A response commits unless a newer one already did (a failed newer poll
 * doesn't count) or the user has since switched tag.
 */
export async function loadSessions(opts: { quiet?: boolean } = {}): Promise<void> {
  const s = getState();
  const gen = ++loadGeneration;
  const tag = s.tag;
  if (!opts.quiet) {
    foregroundGeneration = gen;
    setState({ loading: true, error: null });
  }
  const tagStillSelected = () => getState().tag === tag;
  const ownsLoading = () => !opts.quiet && gen === foregroundGeneration;
  try {
    const sessions = s.mock ? mockSessions().filter((x) => x.tags?.includes(tag)) : await createApi().listSessionsByTag(tag);
    if (!tagStillSelected()) return;
    if (gen > committedGeneration) {
      committedGeneration = gen;
      setState((cur) => ({
        sessions,
        messages: retainTranscripts(cur, sessions),
        loading: ownsLoading() ? false : cur.loading,
        cursor: Math.min(cur.cursor, Math.max(0, cur.automations.length + sessions.length - 1)),
      }));
    } else if (ownsLoading()) {
      setState({ loading: false });
    }
  } catch (e) {
    if (ownsLoading() && tagStillSelected()) setState({ loading: false, error: (e as Error).message });
  }
}

/**
 * Fields the messages POST returns as null ("only populated on get/list") must not
 * erase what the list already knows — except an idle detail (`waiting_for_user`)
 * once the session is live again, which would otherwise keep it from spinning.
 */
function mergeSession(prev: Session, updated: Session): Session {
  const stale = isLive(updated) && isIdleDetail(prev.status_detail);
  return {
    ...prev,
    ...updated,
    structured_output: updated.structured_output ?? prev.structured_output,
    status_detail: updated.status_detail ?? (stale ? null : prev.status_detail),
    title: updated.title ?? prev.title,
  };
}

function upsertSession(updated: Session): void {
  setState((cur) => {
    const i = cur.sessions.findIndex((x) => x.session_id === updated.session_id);
    const sessions = i >= 0 ? cur.sessions.map((x, j) => (j === i ? mergeSession(x, updated) : x)) : [...cur.sessions, updated];
    return { sessions };
  });
}

/**
 * Free-form prompt → the cloud. Appends `message` to the session that made the
 * PR, so the work continues in that same browser session; returns it with its
 * new (working) status already reflected in the list.
 */
export async function continueInCloud(sessionId: string, message: string): Promise<Session> {
  const s = getState();
  let updated: Session;
  if (s.mock) {
    const base = s.sessions.find((x) => x.session_id === sessionId);
    if (!base) throw new Error(`unknown mock session ${sessionId}`);
    mockOverrides.set(sessionId, { status: 'working', settleAt: Date.now() + MOCK_WORK_MS });
    updated = { ...base, status: 'working', status_detail: 'mock: working on your follow-up' };
  } else {
    updated = await createApi().sendMessage(sessionId, message);
  }
  upsertSession(updated);
  invalidateTranscript(sessionId);
  supersedeInflightLoads();
  return getState().sessions.find((x) => x.session_id === updated.session_id) ?? updated;
}

/**
 * Re-reads one session from the cloud into the list row, so what the user is
 * shown (and what a following mutation is computed from) is current rather than
 * whatever the last list load cached. Mock mode has nothing newer to fetch.
 */
export async function refreshSession(sessionId: string): Promise<Session> {
  const s = getState();
  const base = s.sessions.find((x) => x.session_id === sessionId);
  if (!base) throw new Error(`session ${sessionId} is not in the loaded list`);
  if (s.mock) return base;
  const fresh = await createApi().getSession(sessionId);
  if (getState().sessions.some((x) => x.session_id === sessionId)) upsertSession(fresh);
  supersedeInflightLoads();
  return getState().sessions.find((x) => x.session_id === sessionId) ?? mergeSession(base, fresh);
}

/** The cloud's tags moved on since the user was shown them; the row now carries the current ones, so the confirmation must be re-read. */
export class TagsChangedError extends Error {
  constructor(readonly tags: string[]) {
    super('tags changed in the cloud since this was shown — review the new tags and press y again');
  }
}

const sameTags = (a: string[] | null | undefined, b: string[] | null | undefined): boolean =>
  [...(a ?? [])].sort().join('\0') === [...(b ?? [])].sort().join('\0');

/**
 * Delete or complete an issue: rewrites the cloud session's tags (the session
 * itself is untouched). The PUT replaces the whole tag list and the endpoint
 * has no ETag / If-Match, so the session is re-read first and the write is
 * refused (`TagsChangedError`, row updated) if the cloud's tags differ from the
 * ones the user confirmed — the row's tags as of `refreshSession`. That narrows
 * the lost-update window to the GET→PUT gap; it cannot close it client-side.
 * The row leaves the list when it no longer carries the
 * tag the list is built from; otherwise it stays, showing its new tags.
 * Returns the tags now on the session.
 */
export async function resolveSession(sessionId: string, resolution: Resolution): Promise<string[]> {
  const s = getState();
  const base = s.sessions.find((x) => x.session_id === sessionId);
  if (!base) throw new Error(`session ${sessionId} is not in the loaded list`);
  let applied: string[];
  if (s.mock) {
    applied = resolvedTags(base.tags, s.tag, resolution);
    mockTags.set(sessionId, applied);
  } else {
    const api = createApi();
    const current = await api.getSession(sessionId);
    if (!sameTags(current.tags, base.tags)) {
      upsertSession(current);
      supersedeInflightLoads();
      throw new TagsChangedError(current.tags ?? []);
    }
    applied = await api.setTags(sessionId, resolvedTags(current.tags, s.tag, resolution));
  }
  bumpTranscript(sessionId);
  setState((cur) => {
    const { [sessionId]: _gone, ...messages } = cur.messages;
    const stays = applied.includes(cur.tag);
    const sessions = stays
      ? cur.sessions.map((x) => (x.session_id === sessionId ? { ...x, tags: applied } : x))
      : cur.sessions.filter((x) => x.session_id !== sessionId);
    return { sessions, messages, cursor: Math.min(cur.cursor, Math.max(0, cur.automations.length + sessions.length - 1)) };
  });
  supersedeInflightLoads();
  return applied;
}

export async function loadMessages(sessionId: string): Promise<Message[]> {
  const s = getState();
  if (s.messages[sessionId]) return s.messages[sessionId];
  const gen = transcriptGeneration.get(sessionId) ?? 0;
  const messages = s.mock ? mockMessages(sessionId) : await createApi().listMessages(sessionId);
  if ((transcriptGeneration.get(sessionId) ?? 0) === gen) setState((cur) => ({ messages: { ...cur.messages, [sessionId]: messages } }));
  return messages;
}

type MockAutomation = Automation & { latest_session_url?: string };

function mockAutomations(): MockAutomation[] {
  const file = path.join(resolvePackageRoot(), 'fixtures', 'automations.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as MockAutomation[];
}

/** RRULE texts of an automation's schedule triggers, wherever they sit in its condition tree. */
export function recurrencesOf(automation: Pick<Automation, 'triggers'>): string[] {
  const out: string[] = [];
  for (const t of automation.triggers || []) {
    for (const group of t.conditions?.any || []) {
      for (const c of group.all || []) {
        if (c.operator === 'recurrence' && typeof c.value === 'string') out.push(c.value);
      }
    }
  }
  return out;
}

/** The scan findings view of a session: what Enter on the scan automation opens. */
export function scanFindingsUrl(sessionUrl: string): string {
  return `${sessionUrl}?tab=scan_findings&stage=unassigned`;
}

/** One finding inside a scan session's findings view. */
export function scanFindingUrl(sessionUrl: string, findingId: string): string {
  return `${scanFindingsUrl(sessionUrl)}&finding=${encodeURIComponent(findingId)}`;
}

/**
 * Where a fix's finding is looked at: the finding selected in the scan
 * automation's latest run. Null without a finding id, a configured scan
 * automation, or a resolved run.
 */
export function findingUrl(automations: AutomationInfo[], findingId: string | null | undefined): string | null {
  const scan = automations.find((a) => a.role === 'scan' && !a.error && a.latestRunSessionUrl);
  if (!findingId || !scan?.latestRunSessionUrl) return null;
  return scanFindingUrl(scan.latestRunSessionUrl, findingId);
}

/** Where a scan automation's latest run is best looked at: its findings tab. */
export function latestRunUrlFor(sessionUrl: string | null | undefined): string | null {
  return sessionUrl ? scanFindingsUrl(sessionUrl) : null;
}

export function automationInfo(a: Automation, latestRunSessionUrl: string | null | undefined): AutomationInfo {
  return {
    id: a.automation_id,
    role: 'scan',
    name: a.name,
    enabled: a.enabled,
    recurrences: recurrencesOf(a),
    lastFiredAt: a.last_invocation?.fired_at ?? null,
    latestRunSessionUrl: latestRunSessionUrl ?? null,
    latestRunUrl: latestRunUrlFor(latestRunSessionUrl) ?? automationPageUrl(a.automation_id),
    error: null,
  };
}

function automationUnavailable(id: string, error: string): AutomationInfo {
  return { id, role: 'scan', name: null, enabled: true, recurrences: [], lastFiredAt: null, latestRunSessionUrl: null, latestRunUrl: automationPageUrl(id), error };
}

/** The automation ids to show: the configured scan automation; in `--mock` with nothing configured, the fixture's first. */
export function configuredAutomations(config: Config, mock: boolean): Array<{ role: AutomationRole; id: string }> {
  let scan = config.scanAutomationId.trim();
  if (mock && !scan) scan = mockAutomations()[0]?.automation_id ?? '';
  return scan ? [{ role: 'scan', id: scan }] : [];
}

/** A failure that says nothing about the automation itself: network errors, 5xx, timeouts, rate limiting. Other 4xx (deleted, no access) are definitive. */
export function isTransientFailure(e: unknown): boolean {
  return !(e instanceof ApiError) || e.status >= 500 || e.status === 408 || e.status === 429;
}

async function fetchAutomation(id: string, mock: boolean): Promise<{ row: AutomationInfo; transient: boolean }> {
  try {
    if (mock) {
      const a = mockAutomations().find((x) => x.automation_id === id);
      if (!a) throw new ApiError(404, 'not in fixtures/automations.json', '');
      return { row: automationInfo(a, a.latest_session_url), transient: false };
    }
    const api = createApi();
    const [a, latest] = await Promise.all([api.getAutomation(id), api.latestAutomationSession(id).catch(() => null)]);
    return { row: automationInfo(a, latest?.url), transient: false };
  } catch (e) {
    return { row: automationUnavailable(id, (e as Error).message), transient: isTransientFailure(e) };
  }
}

let automationsGeneration = 0;

/**
 * Resolves the configured automations into indicator rows. Never throws: an
 * automation the API can't return is kept with its `error` set (the list hides
 * those rows, see `shownAutomations`).
 */
export async function loadAutomations(): Promise<void> {
  const s = getState();
  const gen = ++automationsGeneration;
  const wanted = configuredAutomations(s.config, s.mock);
  if (!wanted.length) return setState({ automations: [] });
  const results = await Promise.all(wanted.map((w) => fetchAutomation(w.id, s.mock)));
  if (gen !== automationsGeneration) return;
  // A transient failure says nothing about the run already resolved: keep the last good row for that id.
  const prev = getState().automations;
  setState({ automations: results.map(({ row, transient }) => (transient ? prev.find((p) => p.id === row.id && p.role === row.role && !p.error) ?? row : row)) });
}

export function updateConfig(patch: Partial<Config>): void {
  const s = getState();
  const config = { ...s.config, ...patch };
  saveConfig(config, s.configPath);
  setState({ config });
}

function effectiveCredentials(config: Config): { key: string; orgId: string } {
  return { key: effectiveApiKey(config), orgId: effectiveOrgId(config) };
}

/**
 * Saves credential config (`orgId` / `apiKey`, plus anything else in `patch`). When the
 * effective key or organization actually changes, everything loaded under the old
 * credentials is invalidated as one generation boundary: list / transcript / automation
 * responses still in flight can no longer land, cached rows and transcripts are dropped,
 * and — if both are present — the new credentials are loaded. Returns whether they changed.
 */
export function changeCredentials(patch: Partial<Config>): boolean {
  const before = effectiveCredentials(getState().config);
  updateConfig(patch);
  const after = effectiveCredentials(getState().config);
  if (before.key === after.key && before.orgId === after.orgId) return false;
  const s = getState();
  supersedeInflightLoads();
  automationsGeneration++;
  for (const id of new Set([...s.sessions.map((x) => x.session_id), ...Object.keys(s.messages)])) bumpTranscript(id);
  setState({ sessions: [], automations: [], messages: {}, cursor: 0, error: null });
  if (after.key && after.orgId) {
    void loadSessions();
    void loadAutomations();
  }
  return true;
}

export function updatePlaybooks(data: PlaybooksFile): void {
  savePlaybooks(data);
  setState({ playbooks: data });
}

/** Hooks installed by cli.tsx so screens can hand the terminal to a child process. */
export const terminal: { suspend: () => void; resume: () => void } = {
  suspend: () => {},
  resume: () => {},
};
